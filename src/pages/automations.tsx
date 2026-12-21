import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  CircleCheck,
  Clock,
  Copy,
  Download,
  Globe,
  Monitor,
  Play,
  Plus,
  RefreshCw,
  Shield,
  Square,
  Trash2,
  Workflow,
  X,
  Zap,
} from 'lucide-react';
import { api, formatBytes, formatDateTime, timeAgo } from '../lib/api';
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
  nextRunAt?: string | null;
  runCount: number;
  stepCount: number;
  executionCount: number;
  createdAt: string;
}

interface BrowserStepResult {
  index: number;
  action: string;
  selector?: string;
  status: string;
  detail: string;
  url?: string;
  title?: string;
  outputVariable?: string;
  screenshotArtifactId?: string;
  downloadArtifactId?: string;
  durationMs?: number;
}

interface ExecutionLogEntry {
  step: string;
  type: string;
  status: string;
  detail?: string;
  ms?: number;
  engine?: string | null;
  browserSteps?: BrowserStepResult[];
  outputs?: Record<string, unknown>;
}

interface ExecutionRow {
  id: string;
  workflow_id: string;
  workflow_name: string;
  status: string;
  trigger: string;
  input: Record<string, any> | null;
  output: Record<string, any> | null;
  log: ExecutionLogEntry[] | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  job_id?: string | null;
  browser_account_id?: string | null;
}

interface ApprovalRow {
  id: string;
  workflow_id: string | null;
  execution_id: string | null;
  step_name: string;
  action: string;
  reason: string;
  status: string;
  created_at: string;
  decided_at: string | null;
  expires_at: string | null;
  workflow_name: string | null;
  execution_status: string | null;
}

interface BrowserHealth {
  status: string;
  activeEngine: string | null;
  activeVersion: string | null;
  engines: { engine: string; available: boolean; version?: string; error?: string }[];
  worker?: { adapter: string; configured: boolean; connected: boolean; error: string | null; activeRuns: number | null } | null;
  runtime?: Record<string, any>;
  limits?: Record<string, number>;
}

interface BrowserSessionRow {
  id: string;
  name: string;
  accountLabel: string | null;
  websiteId: string | null;
  websiteName: string | null;
  origin: string;
  loginUrl: string | null;
  status: string;
  lastVerifiedAt: string | null;
  expiresAt: string | null;
  lastError: string | null;
  createdAt: string;
  hasSavedState: boolean;
}

interface WebsiteRow {
  id: string;
  name: string;
  url: string;
  category: string;
  loginRequired: boolean;
  defaultTimeoutMs: number;
  allowedDomains: string[];
  instructions: string | null;
  accountCount: number;
  activeAccountCount: number;
  sessionStatus: string;
  lastConnectedAt: string | null;
}

interface OverviewData {
  totalAutomations: number;
  activeAutomations: number;
  scheduledAutomations: number;
  scheduledEnabled: number;
  totalExecutions: number;
  completedExecutions: number;
  failedExecutions: number;
  runningExecutions: number;
  waitingForApprovalExecutions: number;
  pendingApprovals: number;
  usage: {
    runsToday: number;
    dailyLimit: number;
    runsThisMonth: number;
    completedThisMonth: number;
    artifactCount: number;
    artifactBytes: number;
  };
  recentActivity: {
    id: string;
    workflowId: string;
    workflowName: string;
    status: string;
    trigger: string;
    startedAt: string;
    finishedAt: string | null;
    error: string | null;
  }[];
}

interface BrowserStepDraft {
  action: string;
  url: string;
  selector: string;
  value: string;
  text: string;
  key: string;
  outputVariable: string;
  timeoutMs: string;
  requiresApproval: boolean;
  approvalReason: string;
}

const TRIGGER_LABEL: Record<string, string> = {
  manual: 'Manual',
  schedule: 'Schedule',
  webhook: 'Webhook',
  event: 'Event',
};

const CATEGORY_OPTIONS = ['general', 'business', 'dashboard', 'portal', 'ecommerce', 'booking', 'crm', 'other'];

const BROWSER_ACTIONS = [
  'open_url',
  'navigate',
  'reload',
  'go_back',
  'go_forward',
  'click',
  'fill',
  'type',
  'select_option',
  'check',
  'uncheck',
  'press',
  'hover',
  'scroll',
  'wait',
  'wait_for_selector',
  'wait_for_navigation',
  'wait_for_network_idle',
  'submit',
  'assert_title',
  'assert_text',
  'get_title',
  'get_url',
  'is_visible',
  'extract_text',
  'extract_html',
  'extract_links',
  'extract_tables',
  'extract_products',
  'extract_metadata',
  'extract_page',
  'get_element_attributes',
  'screenshot',
  'download_file',
  'upload_file',
  'new_page',
  'evaluate_js',
] as const;

const SELECTOR_ACTIONS = [
  'click', 'fill', 'type', 'check', 'uncheck', 'hover', 'scroll', 'wait_for_selector', 'select_option',
  'extract_text', 'extract_html', 'download_file', 'upload_file', 'get_element_attributes', 'is_visible', 'press', 'submit',
];
const VALUE_ACTIONS = ['fill', 'type', 'select_option'];
const OUTPUT_ACTIONS = [
  'extract_text', 'extract_html', 'extract_links', 'extract_tables', 'extract_products', 'extract_metadata',
  'extract_page', 'screenshot', 'download_file', 'get_title', 'get_url', 'get_element_attributes', 'is_visible',
];

const blankStep = (action = 'open_url'): BrowserStepDraft => ({
  action,
  url: '',
  selector: '',
  value: '',
  text: '',
  key: '',
  outputVariable: '',
  timeoutMs: '15000',
  requiresApproval: false,
  approvalReason: '',
});

function stepToDraft(config: any, fallbackAction = 'open_url'): BrowserStepDraft {
  const first = Array.isArray(config?.steps) ? config.steps[0] : undefined;
  const step = first ?? config ?? {};
  return {
    action: String(step.action ?? fallbackAction),
    url: String(step.url ?? ''),
    selector: String(step.selector ?? ''),
    value: String(step.value ?? ''),
    text: String(step.text ?? ''),
    key: String(step.key ?? ''),
    outputVariable: String(step.outputVariable ?? ''),
    timeoutMs: String(step.timeoutMs ?? 15000),
    requiresApproval: Boolean(step.requiresApproval),
    approvalReason: String(step.approvalReason ?? ''),
  };
}

function draftToBrowserStep(draft: BrowserStepDraft): Record<string, unknown> {
  const step: Record<string, unknown> = { action: draft.action };
  if (draft.url.trim()) step.url = draft.url.trim();
  if (draft.selector.trim()) step.selector = draft.selector.trim();
  if (draft.value !== '') step.value = draft.value;
  if (draft.text !== '') step.text = draft.text;
  if (draft.key.trim()) step.key = draft.key.trim();
  if (draft.outputVariable.trim()) step.outputVariable = draft.outputVariable.trim();
  if (draft.requiresApproval) {
    step.requiresApproval = true;
    if (draft.approvalReason.trim()) step.approvalReason = draft.approvalReason.trim();
  }
  const timeout = Number(draft.timeoutMs);
  if (Number.isFinite(timeout) && timeout > 0) step.timeoutMs = timeout;
  return step;
}

function scheduleSummary(workflow: WorkflowRow): string {
  if (workflow.triggerType !== 'schedule') return TRIGGER_LABEL[workflow.triggerType] ?? workflow.triggerType;
  const cfg = workflow.triggerConfig ?? {};
  if (!cfg.scheduleType || cfg.scheduleType === 'interval') {
    return `Every ${cfg.intervalMinutes ?? 60}m${cfg.timezone ? ` · ${cfg.timezone}` : ''}`;
  }
  if (cfg.scheduleType === 'daily') return `Daily ${cfg.time || '09:00'} · ${cfg.timezone || 'UTC'}`;
  if (cfg.scheduleType === 'weekly') return `Weekly [${(cfg.daysOfWeek ?? []).join(',')}] ${cfg.time || '09:00'} · ${cfg.timezone || 'UTC'}`;
  if (cfg.scheduleType === 'monthly') return `Monthly day ${cfg.dayOfMonth ?? 1} ${cfg.time || '09:00'} · ${cfg.timezone || 'UTC'}`;
  return 'Schedule';
}

export default function AutomationsPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [tab, setTab] = useState<'overview' | 'workflows' | 'websites' | 'browser' | 'executions'>('overview');
  const [builderOpen, setBuilderOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<WorkflowRow | null>(null);
  const [selectedExecution, setSelectedExecution] = useState<ExecutionRow | null>(null);

  // Builder state (controlled so Edit can load an existing workflow)
  const [bName, setBName] = useState('');
  const [bDescription, setBDescription] = useState('');
  const [bTrigger, setBTrigger] = useState('manual');
  const [bInterval, setBInterval] = useState('60');
  const [bScheduleType, setBScheduleType] = useState('interval');
  const [bTime, setBTime] = useState('09:00');
  const [bTimezone, setBTimezone] = useState(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  });
  const [bDaysOfWeek, setBDaysOfWeek] = useState<number[]>([1]);
  const [bDayOfMonth, setBDayOfMonth] = useState('1');
  const [bEnabled, setBEnabled] = useState(true);
  const [bNotify, setBNotify] = useState(false);
  const [bAgentId, setBAgentId] = useState('');
  const [bPrompt, setBPrompt] = useState('');
  const [bWebsiteId, setBWebsiteId] = useState('');
  const [bSessionId, setBSessionId] = useState('');
  const [bSteps, setBSteps] = useState<BrowserStepDraft[]>([blankStep()]);

  const workflows = useQuery<{ workflows: WorkflowRow[] }>({
    queryKey: ['workflows'],
    queryFn: () => api('/workflows'),
  });
  const executions = useQuery<{ executions: ExecutionRow[] }>({
    queryKey: ['workflow-executions'],
    queryFn: () => api('/workflows/executions'),
    refetchInterval: tab === 'executions' || tab === 'overview' ? 8_000 : false,
  });
  const approvals = useQuery<{ approvals: ApprovalRow[] }>({
    queryKey: ['workflow-approvals'],
    queryFn: () => api('/workflows/approvals'),
    refetchInterval: tab === 'executions' || tab === 'overview' ? 8_000 : false,
  });
  const agents = useQuery<{ agents: { id: string; name: string }[] }>({
    queryKey: ['agents'],
    queryFn: () => api('/agents'),
    enabled: builderOpen,
  });
  const websites = useQuery<{ websites: WebsiteRow[] }>({
    queryKey: ['browser-websites'],
    queryFn: () => api('/browser/websites'),
  });
  const browserAccounts = useQuery<{ sessions: BrowserSessionRow[] }>({
    queryKey: ['browser-sessions'],
    queryFn: () => api('/browser/sessions'),
    enabled: tab === 'browser' || builderOpen,
  });
  const browserHealth = useQuery<BrowserHealth>({
    queryKey: ['browser-health'],
    queryFn: () => api('/browser/health'),
    refetchInterval: 60_000,
  });
  const overview = useQuery<OverviewData>({
    queryKey: ['browser-overview'],
    queryFn: () => api('/browser/overview'),
    refetchInterval: tab === 'overview' ? 15_000 : false,
  });

  // Keep the selected execution in sync with polling so the timeline is live.
  useEffect(() => {
    if (!selectedExecution) return;
    const fresh = (executions.data?.executions ?? []).find((row) => row.id === selectedExecution.id);
    if (fresh && (fresh.status !== selectedExecution.status || JSON.stringify(fresh.log) !== JSON.stringify(selectedExecution.log))) {
      setSelectedExecution(fresh);
    }
  }, [executions.data, selectedExecution]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['workflows'] });
    void queryClient.invalidateQueries({ queryKey: ['workflow-executions'] });
    void queryClient.invalidateQueries({ queryKey: ['workflow-approvals'] });
    void queryClient.invalidateQueries({ queryKey: ['browser-sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['browser-websites'] });
    void queryClient.invalidateQueries({ queryKey: ['browser-overview'] });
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
      setTab('executions');
      push({ tone: 'success', title: 'Run queued', description: 'The worker picks it up within a few seconds.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not start run', description: (err as Error).message }),
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => api(`/workflows/executions/${id}/cancel`, { method: 'POST', body: {} }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Cancellation requested' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not cancel', description: (err as Error).message }),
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

  const approvalMutation = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) =>
      api(`/workflows/approvals/${id}/${approve ? 'approve' : 'reject'}`, { method: 'POST', body: {} }),
    onSuccess: (result: any, variables) => {
      invalidate();
      push({
        tone: 'success',
        title: variables.approve ? 'Action approved' : 'Action rejected',
        description: result?.message,
      });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update approval', description: (err as Error).message }),
  });

  const rows = workflows.data?.workflows ?? [];
  const runs = executions.data?.executions ?? [];
  const approvalRows = approvals.data?.approvals ?? [];
  const pendingApprovals = approvalRows.filter((row) => row.status === 'pending');
  const failed = runs.filter((run) => run.status === 'failed').length;
  const running = runs.filter((run) => run.status === 'running').length;
  const successRate = runs.length ? Math.round((runs.filter((run) => run.status === 'success').length / runs.length) * 100) : 0;

  const openCreate = () => {
    setEditingId(null);
    setBName('');
    setBDescription('');
    setBTrigger('manual');
    setBInterval('60');
    setBScheduleType('interval');
    setBTime('09:00');
    setBTimezone((() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      } catch {
        return 'UTC';
      }
    })());
    setBDaysOfWeek([1]);
    setBDayOfMonth('1');
    setBEnabled(true);
    setBNotify(false);
    setBAgentId('');
    setBPrompt('');
    setBWebsiteId('');
    setBSessionId('');
    setBSteps([blankStep()]);
    setBuilderOpen(true);
  };

  const openEdit = async (workflow: WorkflowRow) => {
    try {
      const detail = await api<{ workflow: any; steps: any[] }>(`/workflows/${workflow.id}`);
      const browser = detail.steps.find((step: any) => step.type === 'browser');
      const drafts = browser
        ? (browser.config?.steps ?? []).map((step: any) => ({
            action: String(step.action ?? 'open_url'),
            url: String(step.url ?? ''),
            selector: String(step.selector ?? ''),
            value: String(step.value ?? ''),
            text: String(step.text ?? ''),
            key: String(step.key ?? ''),
            outputVariable: String(step.outputVariable ?? ''),
            timeoutMs: String(step.timeoutMs ?? 15000),
            requiresApproval: Boolean(step.requiresApproval),
            approvalReason: String(step.approvalReason ?? ''),
          }))
        : [blankStep()];
      const cfg = detail.workflow.triggerConfig ?? {};
      setEditingId(workflow.id);
      setBName(detail.workflow.name ?? workflow.name);
      setBDescription(detail.workflow.description ?? '');
      setBTrigger(detail.workflow.triggerType ?? workflow.triggerType);
      setBInterval(String(cfg.intervalMinutes ?? 60));
      setBScheduleType(String(cfg.scheduleType ?? 'interval'));
      setBTime(String(cfg.time ?? '09:00'));
      setBTimezone(String(cfg.timezone ?? 'UTC'));
      setBDaysOfWeek(Array.isArray(cfg.daysOfWeek) && cfg.daysOfWeek.length ? cfg.daysOfWeek.map(Number) : [1]);
      setBDayOfMonth(String(cfg.dayOfMonth ?? 1));
      setBEnabled(Boolean(detail.workflow.isEnabled));
      setBWebsiteId(String(browser?.config?.websiteId ?? ''));
      setBSessionId(String(browser?.config?.sessionId ?? ''));
      setBSteps(drafts.length ? drafts : [blankStep()]);
      setBuilderOpen(true);
    } catch (err) {
      push({ tone: 'error', title: 'Could not load automation', description: (err as Error).message });
    }
  };

  const moveStep = (index: number, dir: -1 | 1) => {
    setBSteps((current) => {
      const next = [...current];
      const target = index + dir;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });
  };

  const updateStep = (index: number, patch: Partial<BrowserStepDraft>) => {
    setBSteps((cur) => cur.map((step, i) => (i === index ? { ...step, ...patch } : step)));
  };

  const submitBuilder = async (event: React.FormEvent) => {
    event.preventDefault();
    const browserSteps = bSteps.map(draftToBrowserStep);
    const steps: Record<string, unknown>[] = [];
    if (bAgentId) {
      steps.push({ type: 'agent', name: 'Run agent', config: { agentId: bAgentId, prompt: bPrompt || 'Continue the workflow.' } });
    }
    steps.push({
      type: 'browser',
      name: 'Browser automation',
      config: {
        steps: browserSteps,
        ...(bWebsiteId ? { websiteId: bWebsiteId } : {}),
        ...(bSessionId ? { sessionId: bSessionId } : {}),
      },
    });
    if (bNotify) {
      steps.push({ type: 'notify', name: 'Notify workspace', config: { title: `${bName || 'Automation'} finished`, body: 'The automation run completed.' } });
    }
    let triggerConfig: Record<string, unknown> = {};
    if (bTrigger === 'schedule') {
      if (bScheduleType === 'interval') triggerConfig = { scheduleType: 'interval', intervalMinutes: Number(bInterval) || 60, timezone: bTimezone || 'UTC' };
      else if (bScheduleType === 'daily') triggerConfig = { scheduleType: 'daily', time: bTime || '09:00', timezone: bTimezone || 'UTC' };
      else if (bScheduleType === 'weekly') triggerConfig = { scheduleType: 'weekly', time: bTime || '09:00', timezone: bTimezone || 'UTC', daysOfWeek: bDaysOfWeek };
      else triggerConfig = { scheduleType: 'monthly', time: bTime || '09:00', timezone: bTimezone || 'UTC', dayOfMonth: Number(bDayOfMonth) || 1 };
    }
    const payload = {
      name: bName.trim(),
      description: bDescription.trim() || null,
      triggerType: bTrigger,
      triggerConfig,
      isEnabled: bEnabled,
      steps,
    };
    try {
      if (editingId) {
        await api(`/workflows/${editingId}`, { method: 'PATCH', body: payload });
        push({ tone: 'success', title: 'Automation updated' });
      } else {
        await api('/workflows', { method: 'POST', body: payload });
        push({ tone: 'success', title: 'Automation created' });
      }
      setBuilderOpen(false);
      invalidate();
    } catch (err) {
      push({ tone: 'error', title: 'Could not save automation', description: (err as Error).message });
    }
  };

  const health = browserHealth.data;
  const healthTone = health?.status === 'available' ? 'success' : health?.status === 'unavailable' ? 'danger' : 'neutral';
  const builderAccounts = (browserAccounts.data?.sessions ?? []).filter((account) => !bWebsiteId || account.websiteId === bWebsiteId);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Automations"
        description="Real browser automations: build workflows, connect accounts, schedule runs and approve sensitive actions."
        actions={
          can('workflow.write') ? (
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
              New automation
            </Button>
          ) : null
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={healthTone}>
          {health?.status === 'available'
            ? `${health.worker ? 'Browser worker: ' : 'Browser engine: '}${health.activeEngine}${health.activeVersion ? ` ${health.activeVersion}` : ''}`
            : health?.status === 'unavailable'
              ? health.worker?.configured
                ? 'Browser worker unavailable'
                : 'Browser engine unavailable on this host'
              : `Browser engine: ${health?.status ?? 'checking…'}`
          }
        </Badge>
        {health?.worker ? (
          <Badge tone={health.worker.connected ? 'success' : 'danger'}>
            worker {health.worker.connected ? 'connected' : 'offline'}{health.worker.activeRuns != null ? ` · ${health.worker.activeRuns} running` : ''}
          </Badge>
        ) : null}
        {health?.engines?.map((engine) => (
          <Badge key={engine.engine} tone={engine.available ? 'success' : 'neutral'}>
            {engine.engine}: {engine.available ? 'installed' : 'not available'}
          </Badge>
        ))}
        <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void browserHealth.refetch()}>
          Re-check
        </Button>
      </div>

      {pendingApprovals.length > 0 ? (
        <Card className="border-warning/40">
          <CardHeader
            title={`${pendingApprovals.length} action${pendingApprovals.length > 1 ? 's' : ''} waiting for approval`}
            description="Sensitive browser actions pause until a workspace member with approval permission decides."
          />
          <CardBody className="space-y-2">
            {pendingApprovals.map((approval) => (
              <div key={approval.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2">
                <Shield className="h-4 w-4 text-warning" />
                <div className="min-w-[200px] flex-1">
                  <p className="text-[13px] font-medium text-fg">
                    {approval.workflow_name ?? 'Automation'} · {approval.step_name}
                    <span className="ml-2 font-mono text-[11px] text-muted">{approval.action}</span>
                  </p>
                  <p className="text-[11.5px] text-muted">{approval.reason}</p>
                </div>
                <span className="text-[11px] text-muted">{timeAgo(approval.created_at)}</span>
                {can('tool.approve') ? (
                  <div className="flex gap-1">
                    <Button size="sm" variant="primary" icon={<Check className="h-3.5 w-3.5" />} loading={approvalMutation.isPending} onClick={() => approvalMutation.mutate({ id: approval.id, approve: true })}>
                      Approve
                    </Button>
                    <Button size="sm" variant="danger" icon={<X className="h-3.5 w-3.5" />} loading={approvalMutation.isPending} onClick={() => approvalMutation.mutate({ id: approval.id, approve: false })}>
                      Reject
                    </Button>
                  </div>
                ) : (
                  <Badge tone="warning">needs approver</Badge>
                )}
              </div>
            ))}
          </CardBody>
        </Card>
      ) : null}

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'overview', label: 'Overview' },
          { id: 'workflows', label: 'Automations', badge: rows.length },
          { id: 'websites', label: 'Websites', badge: websites.data?.websites.length || undefined },
          { id: 'browser', label: 'Browser accounts', badge: browserAccounts.data?.sessions.length || undefined },
          { id: 'executions', label: 'Executions', badge: runs.length || undefined },
        ]}
      />

      {tab === 'overview' ? (
        <div className="space-y-4">
          {overview.isLoading ? (
            <LoadingBlock lines={4} />
          ) : overview.error ? (
            <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
          ) : overview.data ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <StatCard label="Total automations" value={overview.data.totalAutomations} hint={`${overview.data.activeAutomations} active`} icon={<Workflow className="h-4 w-4" />} />
                <StatCard label="Completed executions" value={overview.data.completedExecutions} hint={`${overview.data.totalExecutions} total runs`} icon={<CircleCheck className="h-4 w-4" />} />
                <StatCard label="Failed executions" value={overview.data.failedExecutions} hint={`${successRate}% recent success`} />
                <StatCard label="Scheduled automations" value={overview.data.scheduledAutomations} hint={`${overview.data.scheduledEnabled} enabled`} icon={<Clock className="h-4 w-4" />} />
                <StatCard label="Running now" value={overview.data.runningExecutions} hint={`${running} running in recent log`} icon={<Zap className="h-4 w-4" />} />
                <StatCard label="Pending approvals" value={overview.data.pendingApprovals} hint={`${overview.data.waitingForApprovalExecutions} paused runs`} icon={<Shield className="h-4 w-4" />} />
                <StatCard
                  label="Execution usage (today)"
                  value={`${overview.data.usage.runsToday}/${overview.data.usage.dailyLimit || '∞'}`}
                  hint={`${overview.data.usage.runsThisMonth} runs this month`}
                />
                <StatCard label="Artifacts stored" value={formatBytes(overview.data.usage.artifactBytes)} hint={`${overview.data.usage.artifactCount} screenshots, files and extracts`} icon={<Camera className="h-4 w-4" />} />
              </div>
              <Card>
                <CardHeader
                  title="Recent activity"
                  description="The latest real executions recorded in the database."
                  action={
                    <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void overview.refetch()}>
                      Refresh
                    </Button>
                  }
                />
                <CardBody className="p-0">
                  {overview.data.recentActivity.length === 0 ? (
                    <EmptyState icon={<Zap className="h-5 w-5" />} title="No runs yet" description="Create an automation and run it to see activity here." />
                  ) : (
                    <Table>
                      <thead>
                        <tr>
                          <Th>Automation</Th>
                          <Th>Status</Th>
                          <Th>Trigger</Th>
                          <Th>Started</Th>
                          <Th>Finished</Th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview.data.recentActivity.map((row) => (
                          <tr key={row.id}>
                            <Td className="font-medium">{row.workflowName}</Td>
                            <Td>
                              <Badge tone={statusTone(row.status)}>{row.status}</Badge>
                            </Td>
                            <Td className="capitalize text-muted">{row.trigger}</Td>
                            <Td className="whitespace-nowrap text-muted">{formatDateTime(row.startedAt)}</Td>
                            <Td className="whitespace-nowrap text-muted">{row.finishedAt ? formatDateTime(row.finishedAt) : '—'}</Td>
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                  )}
                </CardBody>
              </Card>
            </>
          ) : null}
        </div>
      ) : null}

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
                description="Build a browser automation: open a site, interact with it, extract data and save screenshots. Every step runs in a real browser."
                action={
                  can('workflow.write') ? (
                    <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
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
                    <Th>Next run</Th>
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
                          {scheduleSummary(workflow)}
                        </div>
                      </Td>
                      <Td className="whitespace-nowrap text-[12px] text-muted">
                        {workflow.triggerType === 'schedule' && workflow.isEnabled && workflow.nextRunAt ? formatDateTime(workflow.nextRunAt) : '—'}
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
                            <Button size="sm" variant="ghost" icon={<Play className="h-3.5 w-3.5" />} onClick={() => runMutation.mutate(workflow.id)}>
                              Run
                            </Button>
                          ) : null}
                          {can('workflow.write') ? (
                            <>
                              <Button size="sm" variant="ghost" onClick={() => void openEdit(workflow)}>
                                Edit
                              </Button>
                              <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setPendingDelete(workflow)}>
                                Delete
                              </Button>
                            </>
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

      {tab === 'websites' ? <WebsitesPanel canWrite={can('workflow.write')} onChanged={invalidate} /> : null}

      {tab === 'browser' ? (
        <BrowserAccountsPanel canWrite={can('workflow.write')} canRun={can('workflow.run')} onChanged={invalidate} />
      ) : null}

      {tab === 'executions' ? (
        <Card>
          <CardHeader
            title="Execution log"
            description="Real worker runs. Select a row to inspect the step timeline, screenshots and extracted data."
            action={
              <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => { void executions.refetch(); void approvals.refetch(); }}>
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
                              Details
                            </Button>
                            {['running', 'waiting_for_approval', 'queued'].includes(run.status) && can('workflow.run') ? (
                              <Button size="sm" variant="danger" icon={<Square className="h-3.5 w-3.5" />} onClick={() => cancelMutation.mutate(run.id)}>
                                Cancel
                              </Button>
                            ) : null}
                            {can('workflow.run') && !['running', 'waiting_for_approval', 'queued'].includes(run.status) ? (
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

      <Modal open={builderOpen} onClose={() => setBuilderOpen(false)} title={editingId ? 'Edit automation' : 'New automation'} size="xl">
        <form onSubmit={submitBuilder} className="space-y-4">
          <Field label="Name">
            <Input value={bName} onChange={(e) => setBName(e.target.value)} required minLength={2} placeholder="Supplier price research" />
          </Field>
          <Field label="Description" hint="optional">
            <Textarea value={bDescription} onChange={(e) => setBDescription(e.target.value)} rows={2} placeholder="Opens the supplier catalog, extracts products and screenshots the result." />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Trigger">
              <Select value={bTrigger} onChange={(e) => setBTrigger(e.target.value)}>
                <option value="manual">Manual</option>
                <option value="schedule">Schedule</option>
                <option value="webhook">Webhook</option>
                <option value="event">Event</option>
              </Select>
            </Field>
            <Field label="Timezone" hint="used by schedules">
              <Input value={bTimezone} onChange={(e) => setBTimezone(e.target.value)} placeholder="UTC" disabled={bTrigger !== 'schedule'} />
            </Field>
          </div>

          {bTrigger === 'schedule' ? (
            <div className="grid gap-3 rounded-xl border border-line bg-elevated/40 p-3 sm:grid-cols-2">
              <Field label="Schedule type">
                <Select value={bScheduleType} onChange={(e) => setBScheduleType(e.target.value)}>
                  <option value="interval">Custom interval</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                </Select>
              </Field>
              {bScheduleType === 'interval' ? (
                <Field label="Interval (minutes)">
                  <Input value={bInterval} onChange={(e) => setBInterval(e.target.value)} type="number" min={1} max={10080} />
                </Field>
              ) : (
                <Field label="Time (24h HH:MM)">
                  <Input value={bTime} onChange={(e) => setBTime(e.target.value)} placeholder="09:00" pattern="([01]?[0-9]|2[0-3]):[0-5][0-9]" required />
                </Field>
              )}
              {bScheduleType === 'weekly' ? (
                <div className="sm:col-span-2">
                  <p className="mb-1 text-[12px] text-muted">Days of week</p>
                  <div className="flex flex-wrap gap-2">
                    {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((label, day) => (
                      <label key={label} className="flex items-center gap-1 rounded-md border border-line px-2 py-1 text-[12px] text-fg">
                        <input
                          type="checkbox"
                          checked={bDaysOfWeek.includes(day)}
                          onChange={(e) =>
                            setBDaysOfWeek((cur) => (e.target.checked ? Array.from(new Set([...cur, day])).sort((a, b) => a - b) : cur.filter((value) => value !== day)))
                          }
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                </div>
              ) : null}
              {bScheduleType === 'monthly' ? (
                <Field label="Day of month">
                  <Input value={bDayOfMonth} onChange={(e) => setBDayOfMonth(e.target.value)} type="number" min={1} max={31} />
                </Field>
              ) : null}
            </div>
          ) : null}

          <div className="rounded-xl border border-line bg-elevated/40 p-3">
            <p className="mb-1 flex items-center gap-2 text-[13px] font-medium text-fg">
              <Globe className="h-4 w-4" /> Website &amp; browser account
            </p>
            <p className="mb-2 text-[11.5px] text-muted">The account is required when the website needs a login. Lumo never sees your password.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Registered website" hint="applies domain allowlist and timeout">
                <Select value={bWebsiteId} onChange={(e) => { setBWebsiteId(e.target.value); setBSessionId(''); }}>
                  <option value="">No website (any public URL)</option>
                  {(websites.data?.websites ?? []).map((website) => (
                    <option key={website.id} value={website.id}>
                      {website.name} — {website.url}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Browser account">
                <Select value={bSessionId} onChange={(e) => setBSessionId(e.target.value)}>
                  <option value="">No saved account</option>
                  {builderAccounts.map((account) => (
                    <option key={account.id} value={account.id} disabled={account.status === 'revoked'}>
                      {account.name}{account.accountLabel ? ` · ${account.accountLabel}` : ''} ({account.status})
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </div>

          <div className="rounded-xl border border-line bg-surface p-3">
            <div className="mb-2 flex items-center gap-2">
              <div className="flex flex-col items-center">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/15 text-primary">
                  <Clock className="h-3.5 w-3.5" />
                </span>
              </div>
              <div>
                <p className="text-[12px] font-medium text-fg">Trigger</p>
                <p className="text-[11px] text-muted">
                  {bTrigger === 'schedule' ? (bScheduleType === 'interval' ? `Every ${bInterval || 60} minutes` : `${bScheduleType} at ${bTime} (${bTimezone || 'UTC'})`) : TRIGGER_LABEL[bTrigger]}
                </p>
              </div>
            </div>

            <div className="space-y-0">
              {bSteps.map((draft, index) => (
                <div key={index}>
                  <div className="flex justify-center py-0.5">
                    <ArrowDown className="h-3.5 w-3.5 text-muted" />
                  </div>
                  <div className="rounded-lg border border-line bg-elevated/60 p-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-elevated font-mono text-[11px] text-muted">{index + 1}</span>
                      <Select value={draft.action} onChange={(e) => updateStep(index, { action: e.target.value })} className="h-9 w-44">
                        {BROWSER_ACTIONS.map((action) => (
                          <option key={action} value={action}>
                            {action.replace(/_/g, ' ')}
                          </option>
                        ))}
                      </Select>
                      {draft.requiresApproval ? <Badge tone="warning">approval</Badge> : null}
                      <div className="ml-auto flex gap-1">
                        <Button type="button" size="sm" variant="ghost" icon={<ArrowUp className="h-3.5 w-3.5" />} onClick={() => moveStep(index, -1)} disabled={index === 0} aria-label="Move up" />
                        <Button type="button" size="sm" variant="ghost" icon={<ArrowDown className="h-3.5 w-3.5" />} onClick={() => moveStep(index, 1)} disabled={index === bSteps.length - 1} aria-label="Move down" />
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          icon={<Copy className="h-3.5 w-3.5" />}
                          aria-label="Duplicate step"
                          onClick={() => setBSteps((cur) => [...cur.slice(0, index + 1), { ...draft }, ...cur.slice(index + 1)])}
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          icon={<Trash2 className="h-3.5 w-3.5" />}
                          aria-label="Delete step"
                          disabled={bSteps.length === 1}
                          onClick={() => setBSteps((cur) => cur.filter((_, i) => i !== index))}
                        />
                      </div>
                    </div>
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      {(draft.action === 'open_url' || draft.action === 'navigate' || draft.action === 'new_page') && (
                        <Field label="URL">
                          <Input value={draft.url} onChange={(e) => updateStep(index, { url: e.target.value })} placeholder="https://example.com" required={draft.action !== 'new_page'} />
                        </Field>
                      )}
                      {SELECTOR_ACTIONS.includes(draft.action) ? (
                        <Field label="Selector / accessible locator">
                          <Input value={draft.selector} onChange={(e) => updateStep(index, { selector: e.target.value })} placeholder="#submit, text=Sign in, [data-testid=go]" />
                        </Field>
                      ) : null}
                      {VALUE_ACTIONS.includes(draft.action) ? (
                        <Field label="Value / text">
                          <Input value={draft.value} onChange={(e) => updateStep(index, { value: e.target.value })} />
                        </Field>
                      ) : null}
                      {(draft.action === 'type' || draft.action === 'assert_text' || draft.action === 'assert_title' || draft.action === 'wait_for_selector') && (
                        <Field label="Text / expected value">
                          <Input value={draft.text} onChange={(e) => updateStep(index, { text: e.target.value })} />
                        </Field>
                      )}
                      {(draft.action === 'press' || draft.action === 'press_key') && (
                        <Field label="Key">
                          <Input value={draft.key} onChange={(e) => updateStep(index, { key: e.target.value })} placeholder="Enter" />
                        </Field>
                      )}
                      {OUTPUT_ACTIONS.includes(draft.action) ? (
                        <Field label="Output variable" hint="result name">
                          <Input value={draft.outputVariable} onChange={(e) => updateStep(index, { outputVariable: e.target.value })} placeholder="products" />
                        </Field>
                      ) : null}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-3">
                      <label className="flex items-center gap-1.5 text-[11.5px] text-fg">
                        <input
                          type="checkbox"
                          checked={draft.requiresApproval}
                          onChange={(e) => updateStep(index, { requiresApproval: e.target.checked })}
                          className="h-3.5 w-3.5 rounded border-line"
                        />
                        Require approval before this step
                      </label>
                      {draft.requiresApproval ? (
                        <Input
                          value={draft.approvalReason}
                          onChange={(e) => updateStep(index, { approvalReason: e.target.value })}
                          placeholder="Why this needs a human decision"
                          className="h-8 max-w-xs"
                        />
                      ) : null}
                    </div>
                  </div>
                </div>
              ))}
            </div>
            <div className="flex justify-center py-0.5">
              <ArrowDown className="h-3.5 w-3.5 text-muted" />
            </div>
            <div className="flex items-center gap-2 rounded-lg border border-dashed border-line px-3 py-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-success/15 text-success">
                <CircleCheck className="h-3.5 w-3.5" />
              </span>
              <div>
                <p className="text-[12px] font-medium text-fg">Completion</p>
                <p className="text-[11px] text-muted">Results, screenshots and files are saved for this workspace.</p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              icon={<Plus className="h-3.5 w-3.5" />}
              className="mt-2"
              onClick={() => setBSteps((cur) => [...cur, blankStep('extract_page')])}
            >
              Add browser action
            </Button>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Agent (optional first step)">
              <Select value={bAgentId} onChange={(e) => setBAgentId(e.target.value)}>
                <option value="">Browser only (no agent step)</option>
                {(agents.data?.agents ?? []).map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Agent prompt" hint="only with an agent">
              <Input value={bPrompt} onChange={(e) => setBPrompt(e.target.value)} placeholder="Summarise the extracted products" />
            </Field>
          </div>
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-[13px] text-fg">
              <input type="checkbox" checked={bEnabled} onChange={(e) => setBEnabled(e.target.checked)} className="h-4 w-4 rounded border-line" />
              Enable this automation immediately
            </label>
            <label className="flex items-center gap-2 text-[13px] text-fg">
              <input type="checkbox" checked={bNotify} onChange={(e) => setBNotify(e.target.checked)} className="h-4 w-4 rounded border-line" />
              Add a workspace notification after the run
            </label>
          </div>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setBuilderOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              {editingId ? 'Save automation' : 'Create automation'}
            </Button>
          </div>
        </form>
      </Modal>

      <ExecutionDetailModal
        execution={selectedExecution}
        onClose={() => setSelectedExecution(null)}
        onCancel={(id) => cancelMutation.mutate(id)}
        onRetry={(id) => retryMutation.mutate(id)}
      />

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

/* -------------------------------------------------------------------------- */
/* Websites                                                                   */
/* -------------------------------------------------------------------------- */

function WebsitesPanel({ canWrite, onChanged }: { canWrite: boolean; onChanged: () => void }) {
  const { push } = useToast();
  const queryClient = useQueryClient();
  const websites = useQuery<{ websites: WebsiteRow[] }>({
    queryKey: ['browser-websites'],
    queryFn: () => api('/browser/websites'),
  });
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<WebsiteRow | null>(null);
  const [pendingDelete, setPendingDelete] = useState<WebsiteRow | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [category, setCategory] = useState('general');
  const [loginRequired, setLoginRequired] = useState(false);
  const [timeoutMs, setTimeoutMs] = useState('30000');
  const [domains, setDomains] = useState('');
  const [instructions, setInstructions] = useState('');

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['browser-websites'] });
    void queryClient.invalidateQueries({ queryKey: ['browser-overview'] });
    onChanged();
  };

  const openCreate = () => {
    setEditing(null);
    setName('');
    setUrl('');
    setCategory('general');
    setLoginRequired(false);
    setTimeoutMs('30000');
    setDomains('');
    setInstructions('');
    setModalOpen(true);
  };
  const openEdit = (website: WebsiteRow) => {
    setEditing(website);
    setName(website.name);
    setUrl(website.url);
    setCategory(website.category);
    setLoginRequired(website.loginRequired);
    setTimeoutMs(String(website.defaultTimeoutMs));
    setDomains(website.allowedDomains.join(', '));
    setInstructions(website.instructions ?? '');
    setModalOpen(true);
  };

  const saveMutation = useMutation({
    mutationFn: () => {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        url: url.trim(),
        category,
        loginRequired,
        defaultTimeoutMs: Number(timeoutMs) || 30000,
        allowedDomains: domains
          .split(/[,\s]+/)
          .map((value) => value.trim())
          .filter(Boolean),
        instructions: instructions.trim() || null,
      };
      return editing
        ? api(`/browser/websites/${editing.id}`, { method: 'PATCH', body: payload })
        : api('/browser/websites', { method: 'POST', body: payload });
    },
    onSuccess: () => {
      setModalOpen(false);
      refresh();
      push({ tone: 'success', title: editing ? 'Website updated' : 'Website registered' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not save website', description: (err as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/browser/websites/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      refresh();
      push({ tone: 'success', title: 'Website deleted' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const rows = websites.data?.websites ?? [];
  return (
    <Card>
      <CardHeader
        title="Registered websites"
        description="Each website has a domain allowlist, a default timeout and optional automation instructions. Automations can only navigate inside the allowlist."
        action={
          canWrite ? (
            <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={openCreate}>
              Add website
            </Button>
          ) : null
        }
      />
      <CardBody className="p-0">
        {websites.isLoading ? (
          <div className="p-4">
            <LoadingBlock lines={3} />
          </div>
        ) : rows.length === 0 ? (
          <EmptyState icon={<Globe className="h-5 w-5" />} title="No websites yet" description="Register a website to control which domains an automation can open and how long it may wait." />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Website</Th>
                <Th>Category</Th>
                <Th>Allowed domains</Th>
                <Th>Accounts</Th>
                <Th>Session</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {rows.map((website) => (
                <tr key={website.id}>
                  <Td>
                    <p className="text-[13px] font-medium text-fg">{website.name}</p>
                    <p className="max-w-xs truncate font-mono text-[11px] text-muted">{website.url}</p>
                  </Td>
                  <Td className="capitalize text-muted">{website.category}{website.loginRequired ? ' · login' : ''}</Td>
                  <Td className="font-mono text-[11px] text-muted">{website.allowedDomains.join(', ')}</Td>
                  <Td className="text-muted">{website.activeAccountCount}/{website.accountCount} connected</Td>
                  <Td>
                    <Badge tone={website.sessionStatus === 'connected' ? 'success' : website.sessionStatus === 'pending_login' ? 'warning' : 'neutral'}>
                      {website.sessionStatus.replace(/_/g, ' ')}
                    </Badge>
                  </Td>
                  <Td>
                    {canWrite ? (
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="ghost" onClick={() => openEdit(website)}>
                          Edit
                        </Button>
                        <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setPendingDelete(website)}>
                          Delete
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

      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={editing ? 'Edit website' : 'Register website'} size="lg">
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            saveMutation.mutate();
          }}
        >
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required placeholder="Supplier portal" />
          </Field>
          <Field label="URL">
            <Input value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="https://portal.example.com" />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Category">
              <Select value={category} onChange={(e) => setCategory(e.target.value)}>
                {CATEGORY_OPTIONS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Default timeout (ms)">
              <Input value={timeoutMs} onChange={(e) => setTimeoutMs(e.target.value)} type="number" min={1000} max={120000} />
            </Field>
          </div>
          <Field label="Allowed domains" hint="comma separated; defaults to the website host">
            <Input value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="portal.example.com, uploads.example.com" />
          </Field>
          <Field label="Website instructions" hint="optional guidance for builders and agents">
            <Textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={3} placeholder="Reports live under Reports → Monthly." />
          </Field>
          <label className="flex items-center gap-2 text-[13px] text-fg">
            <input type="checkbox" checked={loginRequired} onChange={(e) => setLoginRequired(e.target.checked)} className="h-4 w-4 rounded border-line" />
            This website requires a signed-in browser account
          </label>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={saveMutation.isPending}>
              {editing ? 'Save website' : 'Register website'}
            </Button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Delete ${pendingDelete?.name ?? 'website'}?`}
        description="Saved browser accounts stay in the workspace but are no longer linked to this website."
        confirmLabel="Delete website"
      />
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Browser accounts                                                           */
/* -------------------------------------------------------------------------- */

function BrowserAccountsPanel({
  canWrite,
  canRun,
  onChanged,
}: {
  canWrite: boolean;
  canRun: boolean;
  onChanged: () => void;
}) {
  const { push } = useToast();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [accountLabel, setAccountLabel] = useState('');
  const [websiteId, setWebsiteId] = useState('');
  const [origin, setOrigin] = useState('');
  const [loginUrl, setLoginUrl] = useState('');
  const [pendingDelete, setPendingDelete] = useState<BrowserSessionRow | null>(null);
  const sessions = useQuery<{ sessions: BrowserSessionRow[] }>({
    queryKey: ['browser-sessions'],
    queryFn: () => api('/browser/sessions'),
  });
  const websites = useQuery<{ websites: WebsiteRow[] }>({
    queryKey: ['browser-websites'],
    queryFn: () => api('/browser/websites'),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['browser-sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['browser-websites'] });
    void queryClient.invalidateQueries({ queryKey: ['browser-overview'] });
    onChanged();
  };

  const createMutation = useMutation({
    mutationFn: () =>
      api('/browser/sessions', {
        method: 'POST',
        body: {
          name: name.trim(),
          accountLabel: accountLabel.trim() || null,
          websiteId: websiteId || null,
          ...(origin.trim() ? { origin: origin.trim() } : {}),
          loginUrl: loginUrl.trim() || null,
        },
      }),
    onSuccess: () => {
      setName('');
      setAccountLabel('');
      setOrigin('');
      setLoginUrl('');
      refresh();
      push({ tone: 'success', title: 'Browser account saved', description: 'Verify it or connect it to make it active.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not save account', description: (err as Error).message }),
  });
  const verifyMutation = useMutation({
    mutationFn: (id: string) => api<{ verified: boolean; engine: string | null; error?: string }>(`/browser/sessions/${id}/verify`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      refresh();
      push(
        result.verified
          ? { tone: 'success', title: `Account verified with ${result.engine ?? 'the browser engine'}` }
          : { tone: 'error', title: 'Account could not be verified', description: result.error ?? 'The origin did not respond.' },
      );
    },
    onError: (err) => push({ tone: 'error', title: 'Verification failed', description: (err as Error).message }),
  });
  const reconnectMutation = useMutation({
    mutationFn: (id: string) => api<{ verified: boolean; engine: string | null; error?: string }>(`/browser/sessions/${id}/reconnect`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      refresh();
      push(
        result.verified
          ? { tone: 'success', title: 'Account reconnected', description: `Verified with ${result.engine ?? 'the browser engine'}.` }
          : { tone: 'error', title: 'Reconnect failed', description: result.error ?? 'Sign in again and import the new session state.' },
      );
    },
    onError: (err) => push({ tone: 'error', title: 'Reconnect failed', description: (err as Error).message }),
  });
  const disconnectMutation = useMutation({
    mutationFn: (id: string) => api(`/browser/sessions/${id}/disconnect`, { method: 'POST', body: {} }),
    onSuccess: () => {
      refresh();
      push({ tone: 'success', title: 'Account disconnected', description: 'Saved cookies were deleted.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Disconnect failed', description: (err as Error).message }),
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/browser/sessions/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      refresh();
      push({ tone: 'success', title: 'Browser account deleted' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const rows = sessions.data?.sessions ?? [];
  return (
    <Card>
      <CardHeader
        title="Browser accounts"
        description="Each workspace manages its own accounts. Multiple accounts can belong to the same website. Saved session state is encrypted and never returned to the browser."
      />
      <CardBody className="space-y-4">
        {canWrite ? (
          <form
            className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5"
            onSubmit={(event) => {
              event.preventDefault();
              createMutation.mutate();
            }}
          >
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Account name" required />
            <Input value={accountLabel} onChange={(e) => setAccountLabel(e.target.value)} placeholder="Label (e.g. Company Gmail)" />
            <Select value={websiteId} onChange={(e) => { setWebsiteId(e.target.value); setOrigin(''); }}>
              <option value="">No linked website</option>
              {(websites.data?.websites ?? []).map((website) => (
                <option key={website.id} value={website.id}>
                  {website.name}
                </option>
              ))}
            </Select>
            <Input value={origin} onChange={(e) => setOrigin(e.target.value)} placeholder={websiteId ? 'Origin (auto from website)' : 'https://portal.example.com'} />
            <div className="flex gap-2">
              <Input value={loginUrl} onChange={(e) => setLoginUrl(e.target.value)} placeholder="Login URL (optional)" />
              <Button type="submit" variant="primary" loading={createMutation.isPending}>
                Save
              </Button>
            </div>
          </form>
        ) : null}
        <p className="text-[11.5px] text-muted">
          Lumo never asks for or stores passwords. Use Verify to test the saved session, or start a manual login on a host with a display and complete it to capture the authorized session (legitimate MFA is completed by the person there).
        </p>
        {sessions.isLoading ? (
          <LoadingBlock lines={3} />
        ) : rows.length === 0 ? (
          <p className="text-[13px] text-muted">No browser accounts yet. Save one, then verify it to confirm the browser can reach the origin.</p>
        ) : (
          <div className="space-y-2">
            {rows.map((account) => (
              <div key={account.id} className="rounded-lg border border-line px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Monitor className="h-3.5 w-3.5 text-muted" />
                  <span className="text-[13px] font-medium text-fg">{account.name}</span>
                  {account.accountLabel ? <span className="text-[11.5px] text-muted">· {account.accountLabel}</span> : null}
                  {account.websiteName ? <Badge tone="neutral">{account.websiteName}</Badge> : null}
                  <span className="font-mono text-[11px] text-muted">{account.origin}</span>
                  <Badge tone={statusTone(account.status)}>{account.status}</Badge>
                  {account.hasSavedState ? <Badge tone="success">state saved</Badge> : <Badge tone="neutral">no state</Badge>}
                  <span className="text-[11px] text-muted">
                    {account.lastVerifiedAt ? `verified ${timeAgo(account.lastVerifiedAt)}` : `created ${timeAgo(account.createdAt)}`}
                  </span>
                  <div className="ml-auto flex flex-wrap gap-1">
                    {canRun ? (
                      <Button size="sm" variant="ghost" loading={verifyMutation.isPending} onClick={() => verifyMutation.mutate(account.id)}>
                        Verify
                      </Button>
                    ) : null}
                    {canRun && account.status !== 'active' ? (
                      <Button size="sm" variant="ghost" loading={reconnectMutation.isPending} onClick={() => reconnectMutation.mutate(account.id)}>
                        Reconnect
                      </Button>
                    ) : null}
                    {canWrite && account.status !== 'revoked' && account.status !== 'pending' ? (
                      <Button size="sm" variant="ghost" loading={disconnectMutation.isPending} onClick={() => disconnectMutation.mutate(account.id)}>
                        Disconnect
                      </Button>
                    ) : null}
                    {canWrite ? (
                      <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setPendingDelete(account)}>
                        Delete
                      </Button>
                    ) : null}
                  </div>
                </div>
                {account.lastError ? <p className="mt-1 break-words text-[11px] text-danger">{account.lastError}</p> : null}
              </div>
            ))}
          </div>
        )}
      </CardBody>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Delete ${pendingDelete?.name ?? 'browser account'}?`}
        description="The encrypted session state is deleted and automations can no longer use this account."
        confirmLabel="Delete account"
      />
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Execution details                                                          */
/* -------------------------------------------------------------------------- */

function ExecutionDetailModal({
  execution,
  onClose,
  onCancel,
  onRetry,
}: {
  execution: ExecutionRow | null;
  onClose: () => void;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
}) {
  const artifacts = useQuery<{ artifacts: any[] }>({
    queryKey: ['browser-artifacts', execution?.id],
    queryFn: () => api(`/browser/artifacts?executionId=${execution!.id}`),
    enabled: Boolean(execution),
  });

  const browserEntries = (execution?.log ?? []).filter((entry) => entry.browserSteps?.length);
  const screenshots = (artifacts.data?.artifacts ?? []).filter((a) => a.kind === 'screenshot');
  const downloads = (artifacts.data?.artifacts ?? []).filter((a) => a.kind === 'download');

  return (
    <Modal
      open={Boolean(execution)}
      onClose={onClose}
      title={`Run of ${execution?.workflow_name ?? ''}`}
      description={execution ? `Started ${formatDateTime(execution.started_at)} · ${execution.status}` : undefined}
      size="xl"
      footer={
        <div className="flex flex-wrap gap-2">
          {execution && ['running', 'waiting_for_approval', 'queued'].includes(execution.status) ? (
            <Button variant="danger" icon={<Square className="h-3.5 w-3.5" />} onClick={() => execution && onCancel(execution.id)}>
              Cancel run
            </Button>
          ) : null}
          {execution && !['running', 'waiting_for_approval', 'queued'].includes(execution.status) ? (
            <Button variant="outline" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => onRetry(execution.id)}>
              Retry
            </Button>
          ) : null}
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {(execution?.log ?? []).length === 0 ? (
          <p className="text-[12.5px] text-muted">No step log recorded for this run yet.</p>
        ) : (
          (execution?.log ?? []).map((entry, index) => (
            <div key={`${entry.step}-${index}`} className="rounded-lg border border-line bg-elevated/40 px-3 py-2">
              <div className="flex items-center gap-2 text-[12.5px]">
                <Badge tone={statusTone(entry.status)}>{entry.status}</Badge>
                <span className="font-medium text-fg">{entry.step}</span>
                <span className="text-[11px] text-muted">{entry.type}</span>
                {entry.engine ? <Badge tone="accent">{entry.engine}</Badge> : null}
                {entry.ms ? <span className="ml-auto font-mono text-[10.5px] text-muted">{entry.ms}ms</span> : null}
              </div>
              {entry.detail ? <p className="mt-1 break-words text-[11.5px] text-muted">{entry.detail}</p> : null}
              {entry.browserSteps?.length ? (
                <ol className="mt-2 space-y-1">
                  {entry.browserSteps.map((step) => (
                    <li key={step.index} className="flex flex-wrap items-center gap-2 text-[11.5px]">
                      <Badge tone={statusTone(step.status)}>{step.status}</Badge>
                      <span className="font-mono text-fg">{step.index + 1}. {step.action}</span>
                      {step.selector ? <code className="rounded bg-elevated px-1 font-mono text-[10.5px]">{step.selector}</code> : null}
                      {step.url ? <span className="max-w-[260px] truncate text-muted">{step.url}</span> : null}
                      {step.screenshotArtifactId ? (
                        <a
                          className="inline-flex items-center gap-1 text-primary hover:underline"
                          href={`/api/browser/artifacts/${step.screenshotArtifactId}/download`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <Camera className="h-3 w-3" /> screenshot
                        </a>
                      ) : null}
                      {step.downloadArtifactId ? (
                        <a
                          className="inline-flex items-center gap-1 text-primary hover:underline"
                          href={`/api/browser/artifacts/${step.downloadArtifactId}/download`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <Download className="h-3 w-3" /> download
                        </a>
                      ) : null}
                      <span className="text-muted">{step.detail}</span>
                    </li>
                  ))}
                </ol>
              ) : null}
            </div>
          ))
        )}

        {screenshots.length ? (
          <div>
            <p className="mb-2 text-[13px] font-medium text-fg">Screenshots</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {screenshots.map((artifact) => (
                <a key={artifact.id} href={`/api/browser/artifacts/${artifact.id}/download`} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-lg border border-line">
                  <img src={`/api/browser/artifacts/${artifact.id}/download`} alt={artifact.name} className="h-40 w-full object-cover" />
                  <span className="block truncate px-2 py-1 font-mono text-[10.5px] text-muted">{artifact.name}</span>
                </a>
              ))}
            </div>
          </div>
        ) : null}

        {downloads.length ? (
          <div>
            <p className="mb-2 text-[13px] font-medium text-fg">Downloaded files</p>
            <div className="space-y-1">
              {downloads.map((artifact) => (
                <a key={artifact.id} href={`/api/browser/artifacts/${artifact.id}/download`} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-[12.5px] text-primary hover:underline">
                  <Download className="h-3.5 w-3.5" /> {artifact.name}
                  <span className="ml-auto text-muted">{artifact.sizeBytes} bytes</span>
                </a>
              ))}
            </div>
          </div>
        ) : null}

        {browserEntries.length && execution?.output ? (
          <div>
            <p className="mb-2 text-[13px] font-medium text-fg">Extracted output</p>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-elevated/40 p-3 font-mono text-[11px] leading-relaxed">
              {JSON.stringify(execution.output, null, 2)}
            </pre>
            <div className="mt-2 flex gap-2">
              <a href={`/api/browser/extracted/export?executionId=${execution.id}&format=json`} className="text-[12.5px] text-primary hover:underline">
                Export JSON
              </a>
              <a href={`/api/browser/extracted/export?executionId=${execution.id}&format=csv`} className="text-[12.5px] text-primary hover:underline">
                Export CSV
              </a>
            </div>
          </div>
        ) : null}

        {execution?.error ? (
          <p className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger">{execution.error}</p>
        ) : null}
      </div>
    </Modal>
  );
}
