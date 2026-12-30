import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Brain,
  Check,
  ChevronRight,
  FileText,
  Gauge,
  Globe,
  History,
  Loader2,
  Mic,
  Pause,
  Play,
  Plus,
  Rocket,
  Save,
  Send,
  ShieldCheck,
  Sparkles,
  Volume2,
  Wrench,
} from 'lucide-react';
import { api, csrfToken, formatNumber, getStoredOrgId, refreshCsrfToken, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import { ChatPanel } from '../components/chat';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CodeBlock,
  Field,
  Input,
  Label,
  LoadingBlock,
  Modal,
  PageHeader,
  Select,
  Switch,
  Tabs,
  Textarea,
  cn,
  statusTone,
  useToast,
} from '../components/ui';

interface Template {
  key: string;
  name: string;
  category: string;
  description: string;
  purpose: string;
  instructions: string;
  memoryMode: MemoryMode;
  suggestedTools: string[];
  avatarColor: string;
}

type MemoryMode = 'disabled' | 'conversation' | 'long_term' | 'organization';

interface Provider {
  id: string;
  name: string;
  kind: string;
  is_enabled: boolean;
  is_system: boolean;
  api_key_hint: string | null;
  last_test_status: string | null;
}

interface Model {
  id: string;
  model_id: string;
  display_name: string;
}

interface Tool {
  id: string;
  key: string;
  name: string;
  description: string;
  category: string;
  kind: string;
  requiresApproval: boolean;
  isSystem: boolean;
  isEnabled?: boolean;
  integrationId?: string | null;
  config?: {
    provider?: string;
    toolkit?: string;
    toolSlug?: string;
    risk?: 'read' | 'write' | 'unknown';
    integrationId?: string;
  };
}

interface BuilderConnection {
  id: string;
  integrationId: string;
  integrationName: string;
  provider: string;
  mode: string;
  name: string;
  status: string;
  accountLabel: string | null;
  lastVerifiedAt: string | null;
  lastUsedAt: string | null;
  agents: { id: string; name: string }[];
  connectionScope?: string;
}

interface BuilderToolkitAction {
  slug: string;
  name: string;
  description: string;
  risk: 'read' | 'write' | 'unknown';
  enabled: boolean;
}

interface KnowledgeSource {
  id: string;
  name: string;
  type: string;
  status: string;
  chunkCount: number;
}

interface VoiceProvider {
  id: string;
  name: string;
  kind: string;
  voice_count?: number;
}

interface Voice {
  id: string;
  voiceId: string;
  displayName: string;
  language: string | null;
}

interface AgentDetail {
  agent: {
    id: string;
    name: string;
    description: string | null;
    category: string;
    purpose: string | null;
    instructions: string;
    aiProviderId: string | null;
    aiModel: string | null;
    temperature: number;
    maxTokens: number;
    topP: number;
    fallbackModel: string | null;
    voiceProviderId: string | null;
    voiceModelId: string | null;
    voiceSettings: { speed?: number; language?: string };
    memoryMode: MemoryMode;
    memoryConfig: { maxMessages?: number };
    permissions: { allowTools?: boolean };
    status: 'draft' | 'active' | 'paused' | 'archived';
    template: string | null;
    avatarColor: string;
    createdAt: string;
    updatedAt: string;
  };
  tools: { toolId: string; name: string; key: string; requiresApproval: boolean; enabled: boolean }[];
  knowledge: { id: string; name: string; type: string; chunkCount: number; status: string }[];
  deployments: { id: string; channel: string; status: string; publicKey: string | null; lastError: string | null; config: any }[];
  providers: { id: string; name: string; kind: string; is_system: boolean }[];
  voiceProviders: { id: string; name: string; kind: string; models: Voice[] | null }[];
  models: Model[];
  stats: { conversations: number; messages: number; toolExecutions: number; lastActivityAt: string | null };
  versions: { version: number; created_at: string }[];
}

const STEPS = [
  { id: 'identity', label: 'Identity', icon: Bot, hint: 'Name, purpose and personality' },
  { id: 'model', label: 'AI model', icon: Sparkles, hint: 'Provider, model and sampling' },
  { id: 'instructions', label: 'Instructions', icon: FileText, hint: 'System prompt and behaviour' },
  { id: 'capabilities', label: 'Tools & knowledge', icon: Wrench, hint: 'What the agent can reach' },
  { id: 'voice', label: 'Voice', icon: Mic, hint: 'Optional speech output' },
  { id: 'memory', label: 'Memory', icon: Brain, hint: 'Context the agent keeps' },
  { id: 'deploy', label: 'Deploy', icon: Rocket, hint: 'Channels and activation' },
] as const;

type StepId = (typeof STEPS)[number]['id'];

const CATEGORIES = ['personal', 'business', 'sales', 'support', 'marketing', 'research', 'executive', 'hr', 'finance', 'operations', 'custom'];

const EMPTY_DRAFT = {
  name: '',
  description: '',
  category: 'custom',
  purpose: '',
  instructions: '',
  aiProviderId: '',
  aiModel: '',
  temperature: 0.7,
  maxTokens: 1024,
  topP: 1,
  fallbackModel: '',
  voiceProviderId: '',
  voiceModelId: '',
  voiceSpeed: 1,
  voiceLanguage: 'en',
  memoryMode: 'conversation' as MemoryMode,
  maxMessages: 20,
  allowTools: true,
  template: '' as string,
  avatarColor: '#111111',
  tools: [] as { toolId: string; requiresApproval: boolean | null }[],
  knowledgeIds: [] as string[],
  channel: '' as '' | 'link' | 'widget',
};

type Draft = typeof EMPTY_DRAFT;

function draftFromAgent(detail: AgentDetail): Draft {
  const agent = detail.agent;
  return {
    name: agent.name,
    description: agent.description ?? '',
    category: agent.category,
    purpose: agent.purpose ?? '',
    instructions: agent.instructions,
    aiProviderId: agent.aiProviderId ?? '',
    aiModel: agent.aiModel ?? '',
    temperature: agent.temperature,
    maxTokens: agent.maxTokens,
    topP: agent.topP,
    fallbackModel: agent.fallbackModel ?? '',
    voiceProviderId: agent.voiceProviderId ?? '',
    voiceModelId: agent.voiceModelId ?? '',
    voiceSpeed: Number(agent.voiceSettings?.speed ?? 1),
    voiceLanguage: String(agent.voiceSettings?.language ?? 'en'),
    memoryMode: agent.memoryMode,
    maxMessages: Number(agent.memoryConfig?.maxMessages ?? 20),
    allowTools: agent.permissions?.allowTools !== false,
    template: agent.template ?? '',
    avatarColor: agent.avatarColor,
    tools: detail.tools.map((tool) => ({ toolId: tool.toolId, requiresApproval: tool.requiresApproval })),
    knowledgeIds: detail.knowledge.map((source) => source.id),
    channel: '',
  };
}

function toPayload(draft: Draft) {
  return {
    name: draft.name.trim(),
    description: draft.description.trim() || null,
    category: draft.category,
    purpose: draft.purpose.trim() || null,
    instructions: draft.instructions,
    aiProviderId: draft.aiProviderId || null,
    aiModel: draft.aiModel.trim() || null,
    temperature: draft.temperature,
    maxTokens: draft.maxTokens,
    topP: draft.topP,
    fallbackModel: draft.fallbackModel.trim() || null,
    voiceProviderId: draft.voiceProviderId || null,
    voiceModelId: draft.voiceModelId || null,
    voiceSettings: { speed: draft.voiceSpeed, language: draft.voiceLanguage },
    memoryMode: draft.memoryMode,
    memoryConfig: { maxMessages: draft.maxMessages },
    permissions: { allowTools: draft.allowTools },
    template: draft.template || null,
    avatarColor: draft.avatarColor,
    tools: draft.tools.map((tool) => ({ toolId: tool.toolId, requiresApproval: tool.requiresApproval })),
    knowledgeIds: draft.knowledgeIds,
  };
}

function StepNav({ step, setStep, completed }: { step: StepId; setStep: (id: StepId) => void; completed: Set<StepId> }) {
  return (
    <nav className="space-y-0.5">
      {STEPS.map((item, index) => {
        const Icon = item.icon;
        const active = step === item.id;
        return (
          <button
            key={item.id}
            onClick={() => setStep(item.id)}
            className={cn(
              'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
              active ? 'bg-primary/10' : 'hover:bg-elevated',
            )}
          >
            <span
              className={cn(
                'flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[10px] font-semibold',
                active
                  ? 'border-primary/50 bg-primary/15 text-primary'
                  : completed.has(item.id)
                    ? 'border-primary/30 bg-primary/[0.06] text-primary/80'
                    : 'border-line bg-elevated text-muted',
              )}
            >
              {completed.has(item.id) && !active ? <Check className="h-3 w-3" /> : <Icon className="h-3 w-3" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className={cn('block text-[12.5px] font-medium', active ? 'text-primary' : 'text-fg')}>
                {index + 1}. {item.label}
              </span>
              <span className="block truncate text-[10.5px] text-muted">{item.hint}</span>
            </span>
          </button>
        );
      })}
    </nav>
  );
}

function TemplatePicker({ onPick, onBlank }: { onPick: (template: Template) => void; onBlank: () => void }) {
  const { data, isLoading } = useQuery<{ templates: Template[] }>({
    queryKey: ['agent-templates'],
    queryFn: () => api('/agents/templates'),
  });

  return (
    <div className="space-y-5">
      <PageHeader
        title="Create an agent"
        description="Start from a proven template or configure everything yourself. Every field is stored in this workspace."
        actions={
          <Link to="/app/agents">
            <Button variant="ghost" icon={<ArrowLeft className="h-4 w-4" />}>
              Back to agents
            </Button>
          </Link>
        }
      />
      {isLoading ? (
        <div className="grid gap-3 md:grid-cols-3">
          {Array.from({ length: 6 }).map((_, index) => (
            <Card key={index} className="p-4">
              <LoadingBlock lines={3} />
            </Card>
          ))}
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {(data?.templates ?? []).map((template) => (
            <button
              key={template.key}
              onClick={() => onPick(template)}
              className="group rounded-xl border border-line bg-surface p-4 text-left transition-colors hover:border-primary/40"
            >
              <div className="flex items-start gap-3">
                <span
                  className="flex h-9 w-9 items-center justify-center rounded-lg border text-[11px] font-semibold"
                  style={{
                    borderColor: `${template.avatarColor}55`,
                    background: `${template.avatarColor}18`,
                    color: template.avatarColor,
                  }}
                >
                  {template.name.slice(0, 2).toUpperCase()}
                </span>
                <div className="min-w-0">
                  <p className="text-[13.5px] font-semibold text-fg">{template.name}</p>
                  <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-relaxed text-muted">{template.description}</p>
                </div>
                <ChevronRight className="ml-auto h-4 w-4 shrink-0 text-muted transition-colors group-hover:text-primary" />
              </div>
              <div className="mt-3 flex flex-wrap gap-1">
                <Badge tone="neutral">{template.category}</Badge>
                <Badge tone="neutral">{template.memoryMode.replace('_', ' ')} memory</Badge>
              </div>
            </button>
          ))}
          <button
            onClick={onBlank}
            className="flex min-h-[132px] flex-col items-center justify-center rounded-xl border border-dashed border-line bg-surface p-4 text-center transition-colors hover:border-primary/40"
          >
            <Plus className="h-5 w-5 text-primary" />
            <p className="mt-2 text-[13px] font-medium text-fg">Start from scratch</p>
            <p className="mt-0.5 text-[11.5px] text-muted">Configure every field yourself</p>
          </button>
        </div>
      )}
    </div>
  );
}

export default function AgentBuilderPage() {
  const { agentId } = useParams();
  const isNew = !agentId;
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { can } = useAuth();

  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [step, setStep] = useState<StepId>('identity');
  const [tab, setTab] = useState<'configure' | 'test' | 'channels' | 'activity'>(
    params.get('tab') === 'test' ? 'test' : 'configure',
  );
  const [templateChosen, setTemplateChosen] = useState(!isNew);
  const [dirty, setDirty] = useState(false);
  const [showActivate, setShowActivate] = useState(false);
  const [voicePreviewing, setVoicePreviewing] = useState(false);

  const detailQuery = useQuery<AgentDetail>({
    queryKey: ['agent', agentId],
    queryFn: () => api(`/agents/${agentId}`),
    enabled: Boolean(agentId),
  });

  const providersQuery = useQuery<{ providers: Provider[] }>({
    queryKey: ['providers'],
    queryFn: () => api('/providers'),
  });
  const toolsQuery = useQuery<{ tools: Tool[] }>({ queryKey: ['tools'], queryFn: () => api('/tools') });
  const connectionsQuery = useQuery<{ connections: BuilderConnection[] }>({
    queryKey: ['integration-connections'],
    queryFn: () => api('/integrations/connections'),
  });
  const [builderConnectionId, setBuilderConnectionId] = useState<string>('');
  const builderConnections = connectionsQuery.data?.connections ?? [];
  const builderConnection = builderConnections.find((connection) => connection.id === builderConnectionId) ?? null;
  const builderIsComposio = builderConnection?.provider === 'composio';
  const [builderActionSelection, setBuilderActionSelection] = useState<Record<string, boolean | null>>({});
  const builderActionsQuery = useQuery<{ actions: BuilderToolkitAction[] }>({
    queryKey: ['builder-composio-actions', builderConnectionId],
    queryFn: () => api(`/integrations/connections/${builderConnectionId}/actions`),
    // Native connections expose their tools in the Tools list below. Only
    // Composio connections have per-action selection and saving.
    enabled: Boolean(builderConnectionId) && builderIsComposio,
  });
  useEffect(() => {
    if (builderActionsQuery.data) {
      const next: Record<string, boolean | null> = {};
      for (const action of builderActionsQuery.data.actions) next[action.slug] = action.enabled ? true : null;
      setBuilderActionSelection(next);
    }
  }, [builderActionsQuery.data]);
  const saveBuilderActions = useMutation({
    mutationFn: async () => {
      const actions = Object.entries(builderActionSelection)
        .filter(([, enabled]) => enabled === true)
        .map(([slug]) => ({ slug }));
      const result = await api<{ enabled: number }>(`/integrations/connections/${builderConnectionId}/actions`, {
        method: 'POST',
        body: { actions },
      });
      await api<{ redirectUrl: string }>(`/integrations/connections/${builderConnectionId}/test`, { method: 'POST', body: {} }).catch(() => {});
      return result;
    },
    onSuccess: async (result) => {
      push({ tone: 'success', title: 'Tools & Integrations saved', description: `${result.enabled} action(s) enabled for this connected account.` });
      await Promise.all([queryClient.invalidateQueries({ queryKey: ['tools'] }), queryClient.invalidateQueries({ queryKey: ['integration-connections'] }), queryClient.invalidateQueries({ queryKey: ['builder-composio-actions'] })]);
      await toolsQuery.refetch();
    },
    onError: (error) => push({ tone: 'error', title: 'Could not save Tools & Integrations', description: (error as Error).message }),
  });

  const agentPreferredMutation = useMutation({
    mutationFn: (payload: { integrationId: string; credentialId: string }) =>
      api(`/integrations/agents/${agentId}/preferred-account`, { method: 'PUT', body: payload }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['agent', agentId] });
      push({
        tone: 'success',
        title: 'Agent account selected',
        description: 'This agent will use this account for the integration. Its own permissions and approvals still apply.',
      });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not select the account', description: (error as Error).message }),
  });
  const knowledgeQuery = useQuery<{ sources: KnowledgeSource[] }>({
    queryKey: ['knowledge'],
    queryFn: () => api('/knowledge'),
  });
  const voiceQuery = useQuery<{ providers: VoiceProvider[] }>({
    queryKey: ['voice-providers'],
    queryFn: () => api('/voice/providers'),
  });

  const modelsQuery = useQuery<{ models: Model[] }>({
    queryKey: ['provider-models', draft.aiProviderId],
    queryFn: () => api(`/providers/${draft.aiProviderId}/models`),
    enabled: Boolean(draft.aiProviderId),
  });

  const voicesQuery = useQuery<{ voices: Voice[] }>({
    queryKey: ['voice-models', draft.voiceProviderId],
    queryFn: () => api(`/voice/providers/${draft.voiceProviderId}/voices`),
    enabled: Boolean(draft.voiceProviderId),
  });

  useEffect(() => {
    if (detailQuery.data) {
      setDraft(draftFromAgent(detailQuery.data));
      setDirty(false);
    }
  }, [detailQuery.data]);

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
  };

  const existing = detailQuery.data?.agent;
  const providers = providersQuery.data?.providers ?? [];
  const usableProviders = providers.filter((provider) => provider.is_enabled);
  const tools = toolsQuery.data?.tools ?? [];
  const knowledge = knowledgeQuery.data?.sources ?? [];
  const voiceProviders = (voiceQuery.data?.providers ?? []).filter((provider) => Boolean(provider.id));
  const models = modelsQuery.data?.models ?? [];
  const voices = voicesQuery.data?.voices ?? [];

  const completed = useMemo(() => {
    const set = new Set<StepId>();
    if (draft.name.trim()) set.add('identity');
    if (draft.aiProviderId && draft.aiModel) set.add('model');
    if (draft.instructions.trim().length > 20) set.add('instructions');
    if (draft.tools.length || draft.knowledgeIds.length) set.add('capabilities');
    if (draft.voiceProviderId && draft.voiceModelId) set.add('voice');
    if (draft.memoryMode) set.add('memory');
    if (existing?.status === 'active') set.add('deploy');
    return set;
  }, [draft, existing?.status]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const payload = toPayload(draft);
      if (isNew) {
        const created = await api<{ agent: { id: string } }>('/agents', { method: 'POST', body: payload });
        if (draft.channel) {
          await api('/deployments', { method: 'POST', body: { agentId: created.agent.id, channel: draft.channel } }).catch(() => {});
        }
        return created.agent.id;
      }
      await api(`/agents/${agentId}`, { method: 'PATCH', body: payload });
      return agentId!;
    },
    onSuccess: async (id) => {
      setDirty(false);
      push({ tone: 'success', title: isNew ? 'Agent created' : 'Changes saved' });
      await queryClient.invalidateQueries({ queryKey: ['agents'] });
      if (isNew) navigate(`/app/agents/${id}`, { replace: true });
      else await detailQuery.refetch();
    },
    onError: (error) => push({ tone: 'error', title: 'Could not save agent', description: (error as Error).message }),
  });

  const statusMutation = useMutation({
    mutationFn: (status: 'active' | 'paused' | 'archived') =>
      api(`/agents/${agentId}/status`, { method: 'POST', body: { status } }),
    onSuccess: async (_result, status) => {
      push({ tone: 'success', title: `Agent ${status === 'active' ? 'activated' : status}` });
      await detailQuery.refetch();
      await queryClient.invalidateQueries({ queryKey: ['agents'] });
      setShowActivate(false);
    },
    onError: (error) => push({ tone: 'error', title: 'Status change failed', description: (error as Error).message }),
  });

  const previewVoice = async () => {
    if (!existing) return;
    setVoicePreviewing(true);
    const send = () => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken(),
      };
      const orgId = getStoredOrgId();
      if (orgId) headers['x-org-id'] = orgId;
      return fetch(`/api/voice/synthesize`, {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify({ agentId: existing.id, text: 'Hello, this is a voice preview from your agent.' }),
      });
    };
    try {
      let response = await send();
      if (response.status === 403) {
        const probe = response.clone();
        const payload: any = await probe.json().catch(() => null);
        if (payload?.error?.code === 'csrf_failed') {
          await refreshCsrfToken();
          response = await send();
        }
      }
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        const reason = payload?.error?.reason ?? payload?.error?.code;
        const rid = payload?.error?.requestId ? ` (ref ${payload.error.requestId}${reason ? `, ${reason}` : ''})` : '';
        throw new Error(`${payload?.error?.message ?? `Voice provider returned ${response.status}`}${rid}`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      await audio.play();
      audio.onended = () => URL.revokeObjectURL(url);
    } catch (error) {
      push({ tone: 'error', title: 'Voice preview failed', description: (error as Error).message });
    } finally {
      setVoicePreviewing(false);
    }
  };

  if (isNew && !templateChosen) {
    return (
      <TemplatePicker
        onPick={(template) => {
          setDraft({
            ...EMPTY_DRAFT,
            name: template.name,
            description: template.description,
            category: template.category,
            purpose: template.purpose,
            instructions: template.instructions,
            memoryMode: template.memoryMode,
            template: template.key,
            avatarColor: template.avatarColor,
            tools: tools
              .filter((tool) => template.suggestedTools.includes(tool.key))
              .map((tool) => ({ toolId: tool.id, requiresApproval: null })),
          });
          setDirty(true);
          setTemplateChosen(true);
        }}
        onBlank={() => {
          setDraft({ ...EMPTY_DRAFT });
          setDirty(true);
          setTemplateChosen(true);
        }}
      />
    );
  }

  if (agentId && detailQuery.isLoading) {
    return (
      <div className="space-y-4">
        <LoadingBlock lines={2} />
        <Card className="p-6">
          <LoadingBlock lines={6} />
        </Card>
      </div>
    );
  }

  if (agentId && detailQuery.error) {
    return (
      <Card className="p-8 text-center">
        <p className="text-[14px] font-medium text-fg">This agent could not be loaded</p>
        <p className="mt-1 text-[12.5px] text-muted">{(detailQuery.error as Error).message}</p>
        <Link to="/app/agents" className="mt-4 inline-block">
          <Button variant="outline">Back to agents</Button>
        </Link>
      </Card>
    );
  }

  const missingProvider = !draft.aiProviderId || !draft.aiModel;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <Link to="/app/agents" className="mb-2 inline-flex items-center gap-1 text-[12px] text-muted hover:text-fg">
            <ArrowLeft className="h-3 w-3" /> All agents
          </Link>
          <div className="flex flex-wrap items-center gap-2.5">
            <span
              className="flex h-9 w-9 items-center justify-center rounded-lg border text-[11px] font-semibold"
              style={{ borderColor: `${draft.avatarColor}55`, background: `${draft.avatarColor}18`, color: draft.avatarColor }}
            >
              {(draft.name || 'AI').slice(0, 2).toUpperCase()}
            </span>
            <h1 className="text-2xl font-semibold tracking-tight text-fg">{draft.name || 'New agent'}</h1>
            {existing ? <Badge tone={statusTone(existing.status)}>{existing.status}</Badge> : <Badge tone="neutral">unsaved</Badge>}
          </div>
          <p className="mt-1.5 text-[13px] text-muted">
            {existing
              ? `${formatNumber(detailQuery.data?.stats.conversations)} conversations · ${detailQuery.data?.stats.toolExecutions} tool calls · updated ${timeAgo(existing.updatedAt)}`
              : 'Configure the agent, then save it to this workspace.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {existing ? (
            <>
              <Link to={`/app/conversations?agentId=${existing.id}`}>
                <Button variant="ghost" size="md">
                  Conversations
                </Button>
              </Link>
              {existing.status === 'active' ? (
                <Button variant="outline" onClick={() => statusMutation.mutate('paused')} loading={statusMutation.isPending} icon={<Pause className="h-3.5 w-3.5" />}>
                  Pause
                </Button>
              ) : (
                <Button variant="outline" onClick={() => setShowActivate(true)} icon={<Play className="h-3.5 w-3.5" />}>
                  Activate
                </Button>
              )}
            </>
          ) : null}
          {can('agent.write') ? (
            <Button
              variant="primary"
              onClick={() => saveMutation.mutate()}
              loading={saveMutation.isPending}
              disabled={!draft.name.trim() || !draft.instructions.trim()}
              icon={<Save className="h-3.5 w-3.5" />}
            >
              {isNew ? 'Create agent' : dirty ? 'Save changes' : 'Saved'}
            </Button>
          ) : null}
        </div>
      </div>

      {existing ? (
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'configure', label: 'Configuration' },
            { id: 'test', label: 'Test', badge: 'live' },
            { id: 'channels', label: 'Channels', badge: detailQuery.data?.deployments.length || undefined },
            { id: 'activity', label: 'Versions & memory' },
          ]}
        />
      ) : null}

      {tab === 'configure' || isNew ? (
        <div className="grid gap-4 lg:grid-cols-[248px_1fr]">
          <Card className="h-fit lg:sticky lg:top-20">
            <CardBody className="p-2">
              <StepNav step={step} setStep={setStep} completed={completed} />
            </CardBody>
            <div className="border-t border-line px-3 py-2.5">
              <p className="text-[10.5px] leading-relaxed text-muted">
                {completed.size} of {STEPS.length} sections complete
              </p>
              <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-elevated">
                <div className="h-full bg-primary transition-all" style={{ width: `${(completed.size / STEPS.length) * 100}%` }} />
              </div>
            </div>
          </Card>

          <div className="space-y-4">
            {step === 'identity' ? (
              <Card>
                <CardHeader title="Identity" description="How the agent introduces itself and what it is for." />
                <CardBody className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Agent name" htmlFor="name">
                      <Input id="name" value={draft.name} onChange={(event) => update('name', event.target.value)} placeholder="Northwind Support" maxLength={120} />
                    </Field>
                    <Field label="Category" htmlFor="category">
                      <Select id="category" value={draft.category} onChange={(event) => update('category', event.target.value)}>
                        {CATEGORIES.map((category) => (
                          <option key={category} value={category}>
                            {category[0]!.toUpperCase() + category.slice(1)}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  </div>
                  <Field label="Short description" htmlFor="description" hint="Shown in the agent list and public link">
                    <Textarea
                      id="description"
                      rows={2}
                      value={draft.description}
                      onChange={(event) => update('description', event.target.value)}
                      placeholder="Answers customer questions from our policy documents and escalates when unsure."
                      maxLength={2000}
                    />
                  </Field>
                  <Field label="Purpose" htmlFor="purpose" description="One sentence describing success for this agent.">
                    <Input id="purpose" value={draft.purpose} onChange={(event) => update('purpose', event.target.value)} placeholder="Resolve support questions without escalating more than 20% of the time." />
                  </Field>
                  <div>
                    <Label hint="Used for the avatar and widget accent">Accent colour</Label>
                    <div className="flex flex-wrap gap-2">
                      {['#111111', '#242424', '#9CA3AF', '#E5E5E5', '#B45309', '#B42318'].map((color) => (
                        <button
                          key={color}
                          type="button"
                          onClick={() => update('avatarColor', color)}
                          className={cn(
                            'h-8 w-8 rounded-lg border-2 transition-transform',
                            draft.avatarColor === color ? 'scale-110 border-fg' : 'border-transparent',
                          )}
                          style={{ background: color }}
                          aria-label={`Use ${color}`}
                        />
                      ))}
                    </div>
                  </div>
                </CardBody>
              </Card>
            ) : null}

            {step === 'model' ? (
              <Card>
                <CardHeader
                  title="AI provider and model"
                  description="Pick any connection from this workspace. If no key is configured yet, add a provider first."
                  action={
                    <Link to="/app/providers">
                      <Button size="sm" variant="ghost">
                        Manage providers
                      </Button>
                    </Link>
                  }
                />
                <CardBody className="space-y-4">
                  {usableProviders.length === 0 ? (
                    <div className="rounded-lg border border-warning/30 bg-warning/[0.05] px-3 py-2.5 text-[12.5px] text-warning">
                      No enabled AI provider in this workspace. Add a provider with your own API key to run this agent.
                    </div>
                  ) : null}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Provider" htmlFor="provider">
                      <Select
                        id="provider"
                        value={draft.aiProviderId}
                        onChange={(event) => {
                          update('aiProviderId', event.target.value);
                          update('aiModel', '');
                        }}
                      >
                        <option value="">No provider</option>
                        {usableProviders.map((provider) => (
                          <option key={provider.id} value={provider.id}>
                            {provider.name} · {provider.kind.replace('_', ' ')}
                            {provider.is_system ? ' (platform)' : ''}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field
                      label="Model"
                      htmlFor="model"
                      description={models.length ? 'Choose a saved model or type any model id your provider accepts.' : 'Enter the model identifier exactly as your provider expects it.'}
                    >
                      <Input
                        id="model"
                        list="model-options"
                        value={draft.aiModel}
                        onChange={(event) => update('aiModel', event.target.value)}
                        placeholder="gpt-4o-mini"
                      />
                      <datalist id="model-options">
                        {models.map((model) => (
                          <option key={model.id} value={model.model_id}>
                            {model.display_name}
                          </option>
                        ))}
                      </datalist>
                    </Field>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-3">
                    <Field label="Temperature" hint={draft.temperature.toFixed(2)}>
                      <input
                        type="range"
                        min={0}
                        max={2}
                        step={0.05}
                        value={draft.temperature}
                        onChange={(event) => update('temperature', Number(event.target.value))}
                        className="mt-3 w-full accent-[#111111]"
                      />
                    </Field>
                    <Field label="Max tokens" htmlFor="maxTokens">
                      <Input
                        id="maxTokens"
                        type="number"
                        min={16}
                        max={32000}
                        value={draft.maxTokens}
                        onChange={(event) => update('maxTokens', Number(event.target.value))}
                      />
                    </Field>
                    <Field label="Fallback model" htmlFor="fallback" description="Used if the primary model errors.">
                      <Input
                        id="fallback"
                        value={draft.fallbackModel}
                        onChange={(event) => update('fallbackModel', event.target.value)}
                        placeholder="optional"
                      />
                    </Field>
                  </div>
                  {draft.aiProviderId ? (
                    <div className="rounded-lg border border-line bg-surface p-3">
                      <p className="text-[11px] uppercase tracking-wide text-muted">Selected connection</p>
                      <p className="mt-1 font-mono text-[12px] text-fg">
                        {usableProviders.find((provider) => provider.id === draft.aiProviderId)?.name ?? 'Provider'} ·{' '}
                        {draft.aiModel || 'no model selected'}
                      </p>
                      <p className="mt-1 text-[11px] text-muted">
                        Keys: {usableProviders.find((provider) => provider.id === draft.aiProviderId)?.api_key_hint ?? 'not stored'}
                      </p>
                    </div>
                  ) : null}
                </CardBody>
              </Card>
            ) : null}

            {step === 'instructions' ? (
              <Card>
                <CardHeader
                  title="Instructions"
                  description="This is the system prompt. Be explicit about tone, limits and what to do when unsure."
                  action={
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        update(
                          'instructions',
                          'You are a precise, helpful assistant.\n\n- Answer with facts from the knowledge base and cite the document when possible.\n- Never invent prices, policies or commitments.\n- If something is unknown, say so and ask one focused question.\n- Keep replies short and scannable.',
                        )
                      }
                    >
                      Insert starter prompt
                    </Button>
                  }
                />
                <CardBody className="space-y-3">
                  <Textarea
                    rows={16}
                    value={draft.instructions}
                    onChange={(event) => update('instructions', event.target.value)}
                    placeholder="You are…"
                    className="font-mono text-[12.5px] leading-relaxed"
                    maxLength={60000}
                  />
                  <div className="flex items-center justify-between text-[11px] text-muted">
                    <span>{draft.instructions.length.toLocaleString()} / 60 000 characters</span>
                    <span>{draft.instructions.trim().split(/\s+/).filter(Boolean).length} words</span>
                  </div>
                </CardBody>
              </Card>
            ) : null}

            {step === 'capabilities' ? (
              <>
                <Card>
                  <CardHeader
                    title="Tools & Integrations"
                    description="Connect the customer's own accounts (Composio or native OAuth), pick the exact actions this agent may use, then attach those tools below. Read actions run automatically; write actions pause for approval unless you change them."
                    action={
                      <Link to="/app/integrations">
                        <Button size="sm" variant="ghost" icon={<Plus className="h-3 w-3" />}>
                          Connect account
                        </Button>
                      </Link>
                    }
                  />
                  <CardBody className="space-y-3">
                    {(connectionsQuery.data?.connections ?? []).length === 0 ? (
                      <p className="text-[12.5px] text-muted">
                        No connected accounts yet. Open the Integration Center, choose an application, and connect the customer's own account. Only actions the toolkit really supports can be assigned.
                      </p>
                    ) : (
                      <>
                        <Field label="Connected account" htmlFor="builder-connection">
                          <Select id="builder-connection" value={builderConnectionId} onChange={(event) => setBuilderConnectionId(event.target.value)} className="w-full sm:w-96">
                            <option value="">Select a connected account…</option>
                            {(connectionsQuery.data?.connections ?? []).map((connection) => (
                              <option key={connection.id} value={connection.id}>
                                {connection.integrationName} — {connection.accountLabel ?? connection.name} ({connection.status})
                              </option>
                            ))}
                          </Select>
                        </Field>
                        {agentId && builderConnection && builderConnection.status === 'connected' && can('agent.integration_permissions') ? (
                          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-elevated/30 px-3 py-2">
                            <p className="text-[11.5px] text-muted">
                              Use this account when this agent calls {builderConnection.integrationName}.
                            </p>
                            <Button
                              size="sm"
                              variant="outline"
                              loading={agentPreferredMutation.isPending}
                              onClick={() =>
                                agentPreferredMutation.mutate({
                                  integrationId: builderConnection.integrationId,
                                  credentialId: builderConnection.id,
                                })
                              }
                            >
                              Use this account for this agent
                            </Button>
                          </div>
                        ) : null}
                        {builderConnectionId ? (
                          builderConnection && !builderIsComposio ? (
                            <div className="space-y-2 rounded-lg border border-line bg-elevated/30 p-3">
                              <p className="text-[12px] leading-relaxed text-muted">
                                This is a native connection. Lumo reads its tools from the Tools list below — there is no separate action list to save here.
                                Attach the tools this agent may use, then click Save changes at the top.
                              </p>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  const ready = tools.filter((tool) => tool.integrationId === builderConnection.integrationId && tool.isEnabled !== false);
                                  const already = new Set(draft.tools.map((item) => item.toolId));
                                  const additions = ready.filter((tool) => !already.has(tool.id)).map((tool) => ({ toolId: tool.id, requiresApproval: null as boolean | null }));
                                  if (!additions.length) {
                                    push({ tone: 'info', title: 'All tools are already attached', description: ready.length ? `${ready.length} tools from ${builderConnection.integrationName} are attached.` : 'No enabled tools exist for this connection yet.' });
                                    return;
                                  }
                                  update('tools', [...draft.tools, ...additions]);
                                  push({ tone: 'success', title: 'Tools attached', description: `${additions.length} tool(s) added to the draft. Click Save changes at the top to keep them.` });
                                }}
                              >
                                Attach all {builderConnection.integrationName} tools ({tools.filter((tool) => tool.integrationId === builderConnection.integrationId && tool.isEnabled !== false).length})
                              </Button>
                            </div>
                          ) : builderActionsQuery.isLoading ? (
                            <LoadingBlock lines={4} />
                          ) : builderActionsQuery.error ? (
                            <p className="text-[12px] text-danger">{(builderActionsQuery.error as Error).message}</p>
                          ) : (builderActionsQuery.data?.actions ?? []).length === 0 ? (
                            <p className="text-[12px] text-muted">This connection has no actions in the catalog yet. For a native connection, its tools appear in the Tools list below.</p>
                          ) : (
                            <div className="space-y-2">
                              <p className="text-[11.5px] text-muted">
                                Tick only the actions this agent may use. The connected account stays bound to these actions; another agent does not get them automatically.
                              </p>
                              {(builderActionsQuery.data?.actions ?? []).map((action) => (
                                <label key={action.slug} className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2">
                                  <input
                                    type="checkbox"
                                    checked={builderActionSelection[action.slug] === true}
                                    onChange={(event) => setBuilderActionSelection((current) => ({ ...current, [action.slug]: event.target.checked }))}
                                    className="mt-0.5 h-4 w-4 accent-[#111111]"
                                  />
                                  <span className="min-w-0 flex-1">
                                    <span className="flex flex-wrap items-center gap-1.5">
                                      <span className="text-[12.5px] font-medium text-fg">{action.name}</span>
                                      <Badge tone={action.risk === 'read' ? 'neutral' : action.risk === 'write' ? 'warning' : 'neutral'}>
                                        {action.risk === 'read' ? 'Read' : action.risk === 'write' ? 'Write — approval' : 'Approval'}
                                      </Badge>
                                    </span>
                                    <span className="mt-0.5 block text-[11.5px] leading-relaxed text-muted">{action.description}</span>
                                  </span>
                                </label>
                              ))}
                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                <Button size="sm" onClick={() => saveBuilderActions.mutate()} disabled={saveBuilderActions.isPending}>
                                  Save Tools & Integrations
                                </Button>
                                <span className="text-[11.5px] text-muted">Then attach the new tools below with the checkboxes and save the agent.</span>
                              </div>
                            </div>
                          )
                        ) : null}
                      </>
                    )}
                  </CardBody>
                </Card>

                <Card>
                  <CardHeader
                    title="Tools"
                    description="Only attached tools can be called. Approval flags are enforced by the tool engine."
                    action={
                      <Link to="/app/tools">
                        <Button size="sm" variant="ghost" icon={<Plus className="h-3 w-3" />}>
                          New tool
                        </Button>
                      </Link>
                    }
                  />
                  <CardBody className="space-y-2">
                    {tools.length === 0 ? (
                      <p className="text-[12.5px] text-muted">No tools available. Built-in tools ship with the platform — reload after creating one.</p>
                    ) : (
                      tools.map((tool) => {
                        const attached = draft.tools.find((item) => item.toolId === tool.id);
                        return (
                          <div key={tool.id} className="rounded-lg border border-line bg-surface px-3 py-2.5">
                            <div className="flex items-start gap-3">
                              <input
                                type="checkbox"
                                checked={Boolean(attached)}
                                onChange={(event) => {
                                  if (event.target.checked) {
                                    update('tools', [...draft.tools, { toolId: tool.id, requiresApproval: null }]);
                                  } else {
                                    update('tools', draft.tools.filter((item) => item.toolId !== tool.id));
                                  }
                                }}
                                className="mt-0.5 h-4 w-4 accent-[#111111]"
                                id={`tool-${tool.id}`}
                              />
                              <label htmlFor={`tool-${tool.id}`} className="min-w-0 flex-1 cursor-pointer">
                                <span className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-[12.5px] font-medium text-fg">{tool.name}</span>
                                  <Badge tone="neutral" className="font-mono text-[9.5px]">
                                    {tool.key}
                                  </Badge>
                                  {tool.kind === 'http' ? <Badge tone="neutral">HTTP</Badge> : null}
                                </span>
                                <span className="mt-0.5 block text-[11.5px] leading-relaxed text-muted">{tool.description}</span>
                              </label>
                            </div>
                            {attached ? (
                              <div className="mt-2 flex items-center gap-2 pl-7">
                                <span className="text-[10.5px] text-muted">Approval</span>
                                <Select
                                  value={attached.requiresApproval === null ? 'default' : attached.requiresApproval ? 'always' : 'auto'}
                                  onChange={(event) => {
                                    const value = event.target.value;
                                    update(
                                      'tools',
                                      draft.tools.map((item) =>
                                        item.toolId === tool.id
                                          ? {
                                              ...item,
                                              requiresApproval: value === 'default' ? null : value === 'always',
                                            }
                                          : item,
                                      ),
                                    );
                                  }}
                                  className="h-7 w-44 text-[11px]"
                                >
                                  <option value="default">Tool default ({tool.requiresApproval ? 'approval' : 'auto'})</option>
                                  <option value="always">Always require approval</option>
                                  <option value="auto">Run without approval</option>
                                </Select>
                              </div>
                            ) : null}
                          </div>
                        );
                      })
                    )}
                  </CardBody>
                </Card>

                <Card>
                  <CardHeader
                    title="Knowledge sources"
                    description="Selected sources are indexed for retrieval. The agent cites what it finds."
                    action={
                      <Link to="/app/knowledge">
                        <Button size="sm" variant="ghost" icon={<Plus className="h-3 w-3" />}>
                          Add source
                        </Button>
                      </Link>
                    }
                  />
                  <CardBody className="space-y-2">
                    {knowledge.length === 0 ? (
                      <p className="text-[12.5px] text-muted">
                        No knowledge sources yet. Upload a PDF, DOCX, CSV, XLSX or add a URL to ground this agent.
                      </p>
                    ) : (
                      knowledge.map((source) => (
                        <label
                          key={source.id}
                          className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-line bg-surface px-3 py-2"
                        >
                          <input
                            type="checkbox"
                            checked={draft.knowledgeIds.includes(source.id)}
                            onChange={(event) => {
                              if (event.target.checked) update('knowledgeIds', [...draft.knowledgeIds, source.id]);
                              else update('knowledgeIds', draft.knowledgeIds.filter((id) => id !== source.id));
                            }}
                            className="h-4 w-4 accent-[#111111]"
                          />
                          <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg">{source.name}</span>
                          <Badge tone={statusTone(source.status)}>{source.status}</Badge>
                          <span className="font-mono text-[10.5px] text-muted">{source.chunkCount} chunks</span>
                        </label>
                      ))
                    )}
                  </CardBody>
                </Card>
              </>
            ) : null}

            {step === 'voice' ? (
              <Card>
                <CardHeader
                  title="Voice"
                  description="Optional. Speech is only produced when a voice provider and voice are configured and tested."
                  action={
                    <Link to="/app/voice">
                      <Button size="sm" variant="ghost">
                        Manage voice
                      </Button>
                    </Link>
                  }
                />
                <CardBody className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Voice provider" htmlFor="voiceProvider">
                      <Select
                        id="voiceProvider"
                        value={draft.voiceProviderId}
                        onChange={(event) => {
                          update('voiceProviderId', event.target.value);
                          update('voiceModelId', '');
                        }}
                      >
                        <option value="">No voice</option>
                        {voiceProviders.map((provider) => (
                          <option key={provider.id} value={provider.id}>
                            {provider.name} · {provider.kind}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="Voice" htmlFor="voice">
                      <Select
                        id="voice"
                        value={draft.voiceModelId}
                        onChange={(event) => update('voiceModelId', event.target.value)}
                        disabled={!draft.voiceProviderId}
                      >
                        <option value="">{draft.voiceProviderId ? 'Select a voice' : 'Choose a provider first'}</option>
                        {voices.map((voice) => (
                          <option key={voice.id} value={voice.id}>
                            {voice.displayName}
                            {voice.language ? ` (${voice.language})` : ''}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  </div>
                  {draft.voiceProviderId && voices.length === 0 ? (
                    <p className="rounded-lg border border-warning/30 bg-warning/[0.05] px-3 py-2 text-[12px] text-warning">
                      This provider has no saved voices. Add one on the Voice page, or discover voices from the provider.
                    </p>
                  ) : null}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Speed" hint={`${draft.voiceSpeed.toFixed(1)}×`}>
                      <input
                        type="range"
                        min={0.5}
                        max={2}
                        step={0.1}
                        value={draft.voiceSpeed}
                        onChange={(event) => update('voiceSpeed', Number(event.target.value))}
                        className="mt-3 w-full accent-[#111111]"
                      />
                    </Field>
                    <Field label="Language" htmlFor="voiceLanguage">
                      <Input id="voiceLanguage" value={draft.voiceLanguage} onChange={(event) => update('voiceLanguage', event.target.value)} placeholder="en" maxLength={20} />
                    </Field>
                  </div>
                  {existing ? (
                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface p-3">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={previewVoice}
                        loading={voicePreviewing}
                        disabled={!existing.voiceProviderId || !existing.voiceModelId}
                        icon={<Volume2 className="h-3.5 w-3.5" />}
                      >
                        Play voice preview
                      </Button>
                      <p className="text-[11px] text-muted">
                        Uses the saved voice settings. Save changes before previewing an updated voice.
                      </p>
                    </div>
                  ) : (
                    <p className="text-[11.5px] text-muted">Save the agent to preview speech — the endpoint needs a saved agent.</p>
                  )}
                </CardBody>
              </Card>
            ) : null}

            {step === 'memory' ? (
              <>
                <Card>
                  <CardHeader
                    title="Memory"
                    description="Memory is separate from knowledge. Conversation memory replays recent messages; long-term memory stores durable facts."
                  />
                  <CardBody className="space-y-3">
                    <div className="grid gap-2 sm:grid-cols-2">
                      {[
                        { id: 'disabled', title: 'Disabled', body: 'Each request is stateless apart from the current message.' },
                        { id: 'conversation', title: 'Conversation memory', body: 'Replays the last N messages of this conversation.' },
                        { id: 'long_term', title: 'Long-term user memory', body: 'Adds stored facts about the user to each turn.' },
                        { id: 'organization', title: 'Organisation memory', body: 'Shares durable facts across the workspace.' },
                      ].map((option) => (
                        <button
                          key={option.id}
                          type="button"
                          onClick={() => update('memoryMode', option.id as MemoryMode)}
                          className={cn(
                            'rounded-lg border p-3 text-left transition-colors',
                            draft.memoryMode === option.id
                              ? 'border-primary/50 bg-primary/[0.06]'
                              : 'border-line bg-surface hover:border-line/80',
                          )}
                        >
                          <p className="text-[12.5px] font-medium text-fg">{option.title}</p>
                          <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{option.body}</p>
                        </button>
                      ))}
                    </div>
                    {draft.memoryMode !== 'disabled' ? (
                      <Field label="Messages replayed" htmlFor="maxMessages" hint={`${draft.maxMessages} messages`}>
                        <Input
                          id="maxMessages"
                          type="number"
                          min={1}
                          max={100}
                          value={draft.maxMessages}
                          onChange={(event) => update('maxMessages', Number(event.target.value))}
                          className="max-w-[140px]"
                        />
                      </Field>
                    ) : null}
                  </CardBody>
                </Card>

                <Card>
                  <CardHeader title="Permissions" description="Enforced by the tool engine before any execution." />
                  <CardBody>
                    <Switch
                      checked={draft.allowTools}
                      onChange={(next) => update('allowTools', next)}
                      label="Allow tool execution"
                      description="When off, the agent can still answer but every tool call is denied and logged."
                    />
                  </CardBody>
                </Card>
              </>
            ) : null}

            {step === 'deploy' ? (
              <Card>
                <CardHeader
                  title="Activate & deploy"
                  description="Activation requires a provider, a model and instructions. Channels can be added after saving."
                />
                <CardBody className="space-y-4">
                  <div className="grid gap-2 sm:grid-cols-3">
                    {[
                      { id: '', title: 'Save as draft', body: 'Configure later' },
                      { id: 'link', title: 'Shareable link', body: 'Public chat page' },
                      { id: 'widget', title: 'Website widget', body: 'Embed script' },
                    ].map((option) => (
                      <button
                        key={option.id || 'none'}
                        type="button"
                        onClick={() => update('channel', option.id as Draft['channel'])}
                        className={cn(
                          'rounded-lg border p-3 text-left transition-colors',
                          draft.channel === option.id ? 'border-primary/50 bg-primary/[0.06]' : 'border-line bg-surface',
                        )}
                      >
                        <p className="text-[12.5px] font-medium text-fg">{option.title}</p>
                        <p className="mt-0.5 text-[11px] text-muted">{option.body}</p>
                      </button>
                    ))}
                  </div>

                  <div className="rounded-lg border border-line bg-surface p-3 text-[12px]">
                    <p className="font-medium text-fg">Readiness</p>
                    <ul className="mt-1.5 space-y-1">
                      {[
                        { ok: Boolean(draft.name.trim()), text: 'Agent name' },
                        { ok: Boolean(draft.aiProviderId && draft.aiModel), text: 'AI provider and model' },
                        { ok: draft.instructions.trim().length > 20, text: 'Instructions' },
                      ].map((item) => (
                        <li key={item.text} className="flex items-center gap-1.5">
                          {item.ok ? <Check className="h-3 w-3 text-primary" /> : <span className="h-3 w-3 rounded-full border border-line" />}
                          <span className={item.ok ? 'text-muted' : 'text-warning'}>{item.text}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="primary"
                      onClick={() => saveMutation.mutate()}
                      loading={saveMutation.isPending}
                      disabled={!draft.name.trim() || !draft.instructions.trim()}
                    >
                      {isNew ? 'Create agent' : 'Save changes'}
                    </Button>
                    {existing && existing.status !== 'active' ? (
                      <Button
                        variant="outline"
                        onClick={() => statusMutation.mutate('active')}
                        loading={statusMutation.isPending}
                        disabled={missingProvider}
                        icon={<Play className="h-3.5 w-3.5" />}
                      >
                        Activate now
                      </Button>
                    ) : null}
                  </div>
                </CardBody>
              </Card>
            ) : null}

            <div className="flex items-center justify-between">
              <Button
                variant="ghost"
                onClick={() => {
                  const index = STEPS.findIndex((item) => item.id === step);
                  setStep(STEPS[Math.max(0, index - 1)]!.id);
                }}
                disabled={STEPS.findIndex((item) => item.id === step) === 0}
                icon={<ArrowLeft className="h-3.5 w-3.5" />}
              >
                Back
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  const index = STEPS.findIndex((item) => item.id === step);
                  setStep(STEPS[Math.min(STEPS.length - 1, index + 1)]!.id);
                }}
                disabled={STEPS.findIndex((item) => item.id === step) === STEPS.length - 1}
              >
                Next <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'test' && existing ? (
        <div className="grid gap-4 lg:grid-cols-[1.6fr_1fr]">
          <ChatPanel
            endpoint={`/agents/${existing.id}/chat`}
            agentName={existing.name}
            agentColor={existing.avatarColor}
            approvals
            className="h-[620px]"
            emptyHint={
              missingProvider
                ? 'This agent has no provider configured. Test messages will return a real configuration error.'
                : 'Send a message to run the real agent loop with its tools and knowledge.'
            }
          />
          <div className="space-y-3">
            <Card>
              <CardHeader title="Live configuration" />
              <CardBody className="space-y-2 text-[12px]">
                {[
                  ['Provider', providers.find((provider) => provider.id === existing.aiProviderId)?.name ?? 'Not configured'],
                  ['Model', existing.aiModel ?? 'Not configured'],
                  ['Temperature', String(existing.temperature)],
                  ['Max tokens', String(existing.maxTokens)],
                  ['Memory', existing.memoryMode.replace('_', ' ')],
                  ['Tools', `${detailQuery.data?.tools.length ?? 0} attached`],
                  ['Knowledge', `${detailQuery.data?.knowledge.length ?? 0} sources`],
                ].map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-3">
                    <span className="text-muted">{label}</span>
                    <span className="truncate font-mono text-fg/90">{value}</span>
                  </div>
                ))}
              </CardBody>
            </Card>
            <Card>
              <CardHeader title="Before you test" />
              <CardBody className="space-y-2 text-[12px] leading-relaxed text-muted">
                <p>• Tool calls appear inline with their real result or error.</p>
                <p>• Sensitive tools pause for approval; approve them here to continue.</p>
                <p>• Conversations created here are stored and visible in the inbox.</p>
                {!missingProvider ? (
                  <Link to="/app/providers" className="mt-1 inline-block text-primary hover:underline">
                    Test the provider connection
                  </Link>
                ) : (
                  <Link to="/app/providers" className="mt-1 inline-block text-primary hover:underline">
                    Configure a provider
                  </Link>
                )}
              </CardBody>
            </Card>
          </div>
        </div>
      ) : null}

      {tab === 'channels' && existing ? (
        <div className="space-y-4">
          <Card>
            <CardHeader
              title="Deployment channels"
              description="Each channel has its own key and status. Public links only work while the deployment is active."
              action={
                <Link to="/app/deployments">
                  <Button size="sm" variant="outline">
                    Manage all
                  </Button>
                </Link>
              }
            />
            <CardBody className="p-0">
              {detailQuery.data?.deployments.length ? (
                <div className="divide-y divide-line/60">
                  {detailQuery.data.deployments.map((deployment) => (
                    <div key={deployment.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
                      <Badge tone={statusTone(deployment.status)}>{deployment.status}</Badge>
                      <span className="text-[12.5px] capitalize text-fg">{deployment.channel}</span>
                      {deployment.channel === 'link' || deployment.channel === 'widget' ? (
                        <a
                          href={`/chat/${deployment.publicKey}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[12px] text-primary hover:underline"
                        >
                          <Globe className="h-3 w-3" /> Open link
                        </a>
                      ) : null}
                      <span className="ml-auto font-mono text-[10.5px] text-muted">{deployment.publicKey?.slice(0, 18) ?? ''}</span>
                      {deployment.lastError ? <span className="w-full text-[11px] text-danger">{deployment.lastError}</span> : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="px-5 py-8 text-center">
                  <p className="text-[12.5px] text-muted">No channels yet.</p>
                  <Link to="/app/deployments" className="mt-2 inline-block">
                    <Button size="sm" variant="primary" icon={<Send className="h-3.5 w-3.5" />}>
                      Create a deployment
                    </Button>
                  </Link>
                </div>
              )}
            </CardBody>
          </Card>
          <div className="grid gap-3 md:grid-cols-2">
            <Card>
              <CardHeader title="Embed snippet" description="Shown once a widget deployment exists." />
              <CardBody>
                <CodeBlock
                  code={`<script src="${window.location.origin}/widget.js"\n  data-agent-key="WIDGET_KEY"\n  data-color="${existing.avatarColor}"\n  data-label="Chat with ${existing.name}"></script>`}
                  label="HTML"
                />
              </CardBody>
            </Card>
            <Card>
              <CardHeader title="API call" description="Use a scoped API key from Deployments & API." />
              <CardBody>
                <CodeBlock
                  code={`curl -X POST ${window.location.origin}/api/v1/agents/${existing.id}/chat \\\n  -H "Authorization: Bearer nx_live_…" \\\n  -H "Content-Type: application/json" \\\n  -d '{"message":"Hello"}'`}
                  label="bash"
                />
              </CardBody>
            </Card>
          </div>
        </div>
      ) : null}

      {tab === 'activity' && existing ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader title="Versions" description="A snapshot is written on creation and on every activation." />
            <CardBody className="p-0">
              {detailQuery.data?.versions.length ? (
                <ul className="divide-y divide-line/60">
                  {detailQuery.data.versions.map((version) => (
                    <li key={version.version} className="flex items-center gap-2 px-5 py-2.5 text-[12.5px]">
                      <History className="h-3 w-3 text-muted" />
                      <span className="font-mono text-fg">v{version.version}</span>
                      <span className="ml-auto text-muted">{timeAgo(version.created_at)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-5 py-6 text-center text-[12px] text-muted">No versions yet.</p>
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Agent stats" description="Counted from stored records." />
            <CardBody className="grid grid-cols-2 gap-3">
              {[
                ['Conversations', detailQuery.data?.stats.conversations ?? 0],
                ['Messages', detailQuery.data?.stats.messages ?? 0],
                ['Tool executions', detailQuery.data?.stats.toolExecutions ?? 0],
                ['Last activity', timeAgo(detailQuery.data?.stats.lastActivityAt)],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-lg border border-line bg-surface p-3">
                  <p className="text-[11px] uppercase tracking-wide text-muted">{label}</p>
                  <p className="mt-1 text-[15px] font-semibold text-fg">{value}</p>
                </div>
              ))}
            </CardBody>
          </Card>
          <Card className="lg:col-span-2">
            <CardHeader title="Memory" description="Durable facts stored by this agent. Long-term and organisation modes write here." />
            <AgentMemory agentId={existing.id} />
          </Card>
        </div>
      ) : null}

      <Modal
        open={showActivate}
        onClose={() => setShowActivate(false)}
        title="Activate this agent?"
        description="Active agents accept conversations on their deployed channels. Activation writes a new version snapshot."
        footer={
          <>
            <Button variant="ghost" onClick={() => setShowActivate(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => statusMutation.mutate('active')} loading={statusMutation.isPending} icon={<Gauge className="h-4 w-4" />}>
              Activate
            </Button>
          </>
        }
      >
        <div className="space-y-2 text-[12.5px] text-muted">
          {[
            ['Provider configured', Boolean(existing?.aiProviderId)],
            ['Model selected', Boolean(existing?.aiModel)],
            ['Instructions present', Boolean(existing?.instructions?.trim())],
          ].map(([label, ok]) => (
            <div key={String(label)} className="flex items-center gap-2">
              {ok ? <Check className="h-3.5 w-3.5 text-primary" /> : <ShieldCheck className="h-3.5 w-3.5 text-warning" />}
              <span>{label}</span>
            </div>
          ))}
        </div>
      </Modal>
    </div>
  );
}

function AgentMemory({ agentId }: { agentId: string }) {
  const { data, isLoading } = useQuery<{ memories: { id: string; key: string; value: string; scope: string; created_at: string }[] }>({
    queryKey: ['agent-memory', agentId],
    queryFn: () => api(`/agents/${agentId}/memory`),
  });

  if (isLoading) {
    return (
      <CardBody>
        <div className="flex items-center gap-2 text-[12px] text-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading memory…
        </div>
      </CardBody>
    );
  }

  if (!data?.memories.length) {
    return (
      <CardBody>
        <p className="text-[12px] text-muted">
          No stored memories yet. The agent writes here when it uses memory tools in long-term or organisation mode.
        </p>
      </CardBody>
    );
  }

  return (
    <CardBody className="space-y-2">
      {data.memories.map((memory) => (
        <div key={memory.id} className="rounded-lg border border-line bg-surface px-3 py-2">
          <div className="flex items-center gap-2">
            <Badge tone="neutral">{memory.scope}</Badge>
            <span className="font-mono text-[11px] text-fg">{memory.key}</span>
            <span className="ml-auto text-[10.5px] text-muted">{timeAgo(memory.created_at)}</span>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-muted">{memory.value}</p>
        </div>
      ))}
    </CardBody>
  );
}
