import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  Bell,
  Boxes,
  Check,
  CreditCard,
  Database,
  Eye,
  Globe,
  HardDrive,
  Image,
  Mail,
  MapPin,
  MessageCircle,
  Mic,
  Monitor,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  ScanText,
  Search,
  Send,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Video,
  Volume2,
  Webhook,
  Wrench,
} from 'lucide-react';
import { api, formatDateTime, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import { AdminTabs } from '../components/layout';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  LoadingBlock,
  Modal,
  PageHeader,
  Select,
  Switch,
  Textarea,
  cn,
  statusTone,
  useToast,
} from '../components/ui';

interface CatalogFieldOption {
  value: string;
  label: string;
}

interface CatalogField {
  key: string;
  label: string;
  type: 'text' | 'password' | 'url' | 'number' | 'boolean' | 'select' | 'multiselect' | 'json' | 'keyvalue' | 'textarea';
  required?: boolean;
  requiredForAdapters?: string[];
  secret?: boolean;
  placeholder?: string;
  description?: string;
  example?: string;
  options?: CatalogFieldOption[];
  min?: number;
  max?: number;
  step?: number;
  adapters?: string[];
  defaultValue?: any;
}

interface CatalogAdapter {
  id: string;
  label: string;
  description: string;
}

interface CatalogCategory {
  id: string;
  label: string;
  description: string;
  runtime: 'wired' | 'configurable';
  runtimeNote?: string;
  adapters: CatalogAdapter[];
  fields: CatalogField[];
}

interface ConfigProvider {
  id: string;
  scope: 'organization' | 'platform';
  orgId: string | null;
  category: string;
  name: string;
  adapter: string;
  description: string | null;
  baseUrl: string | null;
  config: Record<string, any>;
  secretHints: Record<string, string>;
  headerNames: string[];
  headerHints: Record<string, string>;
  capabilities: string[];
  docsUrl: string | null;
  isEnabled: boolean;
  isActive: boolean;
  isDefault: boolean;
  status: string;
  lastTestStatus: string | null;
  lastTestError: string | null;
  lastTestLatencyMs: number | null;
  lastTestedAt: string | null;
  completeness: number;
  missingFields: { key: string; label: string }[];
  updatedAt: string;
}

const CATEGORY_ICON: Record<string, React.ReactNode> = {
  stt: <Mic className="h-4 w-4" />,
  tts: <Volume2 className="h-4 w-4" />,
  voice_processing: <SlidersHorizontal className="h-4 w-4" />,
  audio_processing: <Mic className="h-4 w-4" />,
  ocr: <ScanText className="h-4 w-4" />,
  image_generation: <Image className="h-4 w-4" />,
  image_understanding: <Eye className="h-4 w-4" />,
  video_processing: <Video className="h-4 w-4" />,
  embeddings: <Boxes className="h-4 w-4" />,
  vector_database: <Boxes className="h-4 w-4" />,
  database: <Database className="h-4 w-4" />,
  email: <Mail className="h-4 w-4" />,
  whatsapp: <MessageCircle className="h-4 w-4" />,
  telegram: <Send className="h-4 w-4" />,
  integrations: <Webhook className="h-4 w-4" />,
  browser_automation: <Monitor className="h-4 w-4" />,
  storage: <HardDrive className="h-4 w-4" />,
  webhooks: <Webhook className="h-4 w-4" />,
  payments: <CreditCard className="h-4 w-4" />,
  notifications: <Bell className="h-4 w-4" />,
  search: <Search className="h-4 w-4" />,
  maps: <MapPin className="h-4 w-4" />,
  monitoring: <Activity className="h-4 w-4" />,
  other: <Wrench className="h-4 w-4" />,
};

const COMMON_KEYS = new Set(['baseUrl', 'timeoutMs', 'params', 'testPath', 'testMethod']);

function isSecretField(field: CatalogField): boolean {
  return Boolean(field.secret || field.type === 'password');
}

function applies(field: CatalogField, adapter: string): boolean {
  return !field.adapters?.length || field.adapters.includes(adapter);
}

function requiredFor(field: CatalogField, adapter: string): boolean {
  return Boolean(field.required || field.requiredForAdapters?.includes(adapter));
}

function parseHeaderLines(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf(':');
    if (index <= 0) throw new Error(`Header line "${trimmed.slice(0, 40)}" must look like Header-Name: value`);
    headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return headers;
}

/* ------------------------------- key/value editor --------------------------- */

function KeyValueEditor({
  value,
  onChange,
  addLabel = 'Add parameter',
}: {
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  addLabel?: string;
}) {
  const [rows, setRows] = useState<{ key: string; value: string }[]>(() =>
    Object.entries(value ?? {}).map(([key, val]) => ({ key, value: String(val ?? '') })),
  );
  const update = (next: { key: string; value: string }[]) => {
    setRows(next);
    const nextValue: Record<string, string> = {};
    for (const row of next) {
      const key = row.key.trim();
      if (key && row.value !== '') nextValue[key] = row.value;
    }
    onChange(nextValue);
  };
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <input
            value={row.key}
            onChange={(event) => update(rows.map((item, i) => (i === index ? { ...item, key: event.target.value } : item)))}
            placeholder="Parameter name"
            aria-label="Parameter name"
            className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 text-[13px] text-fg outline-none focus:border-primary/70"
          />
          <input
            value={row.value}
            onChange={(event) => update(rows.map((item, i) => (i === index ? { ...item, value: event.target.value } : item)))}
            placeholder="Value"
            aria-label="Parameter value"
            className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 text-[13px] text-fg outline-none focus:border-primary/70"
          />
          <Button type="button" size="sm" variant="ghost" onClick={() => update(rows.filter((_, i) => i !== index))} aria-label="Remove parameter">
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      ))}
      <Button type="button" size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setRows((current) => [...current, { key: '', value: '' }])}>
        {addLabel}
      </Button>
    </div>
  );
}

/* ---------------------------------- form ----------------------------------- */

interface FormState {
  name: string;
  description: string;
  adapter: string;
  baseUrl: string;
  docsUrl: string;
  config: Record<string, any>;
  secrets: Record<string, string>;
  clearSecretKeys: string[];
  headers: { key: string; value: string; saved?: boolean }[];
  clearHeaderKeys: string[];
  capabilities: string;
}

function emptyForm(category: CatalogCategory, adapter?: string): FormState {
  const chosen = adapter || category.adapters[0]?.id || 'custom_rest';
  const config: Record<string, any> = {};
  for (const field of category.fields) {
    if (isSecretField(field) || field.key === 'baseUrl') continue;
    if (!applies(field, chosen)) continue;
    if (field.defaultValue !== undefined) config[field.key] = Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue;
    if (field.type === 'keyvalue') config[field.key] = {};
    if (field.type === 'multiselect' && !config[field.key]) config[field.key] = field.defaultValue ?? [];
    if (field.type === 'boolean' && config[field.key] === undefined) config[field.key] = field.defaultValue ?? false;
  }
  return { name: '', description: '', adapter: chosen, baseUrl: '', docsUrl: '', config, secrets: {}, clearSecretKeys: [], headers: [], clearHeaderKeys: [], capabilities: '' };
}

function formFromProvider(category: CatalogCategory, provider: ConfigProvider): FormState {
  const config: Record<string, any> = {};
  for (const field of category.fields) {
    if (isSecretField(field) || field.key === 'baseUrl' || !applies(field, provider.adapter)) continue;
    const value = provider.config?.[field.key];
    if (value !== undefined) config[field.key] = value;
    else if (field.type === 'keyvalue') config[field.key] = {};
    else if (field.type === 'multiselect') config[field.key] = field.defaultValue ?? [];
    else if (field.type === 'boolean') config[field.key] = field.defaultValue ?? false;
    else if (field.defaultValue !== undefined) config[field.key] = field.defaultValue;
  }
  return {
    name: provider.name,
    description: provider.description ?? '',
    adapter: provider.adapter,
    baseUrl: provider.baseUrl ?? '',
    docsUrl: provider.docsUrl ?? '',
    config,
    secrets: {},
    clearSecretKeys: [],
    headers: provider.headerNames.map((key) => ({ key, value: '', saved: true })),
    clearHeaderKeys: [],
    capabilities: (provider.capabilities ?? []).join(', '),
  };
}

function DynamicField({
  field,
  adapter,
  form,
  setForm,
  savedHint,
}: {
  field: CatalogField;
  adapter: string;
  form: FormState;
  setForm: (updater: (current: FormState) => FormState) => void;
  savedHint?: string;
}) {
  const required = requiredFor(field, adapter);
  const value = isSecretField(field) ? form.secrets[field.key] ?? '' : form.config[field.key];
  const setConfig = (next: any) => setForm((current) => ({ ...current, config: { ...current.config, [field.key]: next } }));
  const setSecret = (next: string) => setForm((current) => ({ ...current, secrets: { ...current.secrets, [field.key]: next } }));
  const label = (
    <span>
      {field.label}
      {required ? <span className="ml-0.5 text-danger">*</span> : null}
    </span>
  );
  const baseProps = { id: `cfg-${field.key}`, 'aria-label': field.label };
  return (
    <div className={field.type === 'json' || field.type === 'textarea' || field.type === 'keyvalue' || field.type === 'multiselect' ? 'sm:col-span-2' : ''}>
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <label htmlFor={baseProps.id} className="text-[13px] font-medium text-fg">{label}</label>
        {required ? <span className="text-[11px] text-muted">required</span> : null}
      </div>
      {field.type === 'boolean' ? (
        <Switch checked={Boolean(value)} onChange={setConfig} label={<span className="text-[12.5px] text-fg">{value ? 'Enabled' : 'Disabled'}</span>} />
      ) : field.type === 'select' ? (
        <Select {...baseProps} value={String(value ?? '')} onChange={(event) => setConfig(event.target.value)}>
          <option value="">Select…</option>
          {(field.options ?? []).map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </Select>
      ) : field.type === 'multiselect' ? (
        <div className="flex flex-wrap gap-2">
          {(field.options ?? []).map((option) => {
            const selected = Array.isArray(value) ? value.includes(option.value) : false;
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => {
                  const current = Array.isArray(value) ? value : [];
                  setConfig(selected ? current.filter((item: string) => item !== option.value) : [...current, option.value]);
                }}
                className={cn(
                  'rounded-full border px-3 py-1.5 text-[12px] transition-colors',
                  selected ? 'border-primary bg-primary text-on-primary' : 'border-line bg-surface text-muted hover:text-fg',
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      ) : field.type === 'keyvalue' ? (
        <KeyValueEditor value={value && typeof value === 'object' ? value : {}} onChange={setConfig} addLabel={field.key === 'params' ? 'Add parameter' : 'Add item'} />
      ) : field.type === 'json' ? (
        <Textarea
          {...baseProps}
          rows={4}
          value={typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2)}
          onChange={(event) => {
            try {
              setConfig(event.target.value.trim() ? JSON.parse(event.target.value) : {});
            } catch {
              /* keep the raw text while the user is typing */
            }
          }}
          placeholder="{}"
          className="font-mono text-[12px]"
        />
      ) : field.type === 'textarea' ? (
        <Textarea {...baseProps} rows={3} value={String(value ?? '')} onChange={(event) => setConfig(event.target.value)} placeholder={field.placeholder} />
      ) : (
        <input
          {...baseProps}
          type={field.type === 'password' ? 'password' : field.type === 'number' ? 'number' : field.type === 'url' ? 'url' : 'text'}
          value={isSecretField(field) ? value : value ?? ''}
          onChange={(event) => (isSecretField(field) ? setSecret(event.target.value) : setConfig(field.type === 'number' ? (event.target.value === '' ? '' : Number(event.target.value)) : event.target.value))}
          placeholder={isSecretField(field) && savedHint ? `Saved (${savedHint}) — leave blank to keep` : savedHint ? `Saved (${savedHint})` : field.placeholder}
          min={field.min}
          max={field.max}
          step={field.step}
          autoComplete="off"
          className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-sm text-fg outline-none transition-colors placeholder:text-muted/55 focus:border-primary/70 focus:ring-4 focus:ring-primary/10"
        />
      )}
      {field.description ? <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted">{field.description}</p> : null}
      {field.example ? <p className="mt-0.5 text-[11px] text-muted/80">Example: <span className="font-mono">{field.example}</span></p> : null}
    </div>
  );
}

/* ------------------------------ configuration UI ---------------------------- */

export function ConfigurationManager({
  scope = 'tenant',
  initialCategory,
  categoriesFilter,
}: {
  scope?: 'tenant' | 'platform';
  initialCategory?: string;
  categoriesFilter?: string[];
}) {
  const base = scope === 'platform' ? '/admin/configuration' : '/configuration';
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [selectedCategory, setSelectedCategory] = useState(initialCategory || 'stt');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ConfigProvider | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ConfigProvider | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [headersText, setHeadersText] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (initialCategory) setSelectedCategory(initialCategory);
  }, [initialCategory]);

  const catalogQuery = useQuery<{ categories: CatalogCategory[]; hint: string }>({
    queryKey: ['configuration-catalog'],
    queryFn: () => api(`${base}/catalog`),
  });
  const providersQuery = useQuery<{ providers: ConfigProvider[] }>({
    queryKey: ['configuration-providers', scope],
    queryFn: () => api(`${base}/providers`),
  });

  const categories = useMemo(() => {
    const list = catalogQuery.data?.categories ?? [];
    return categoriesFilter?.length ? list.filter((category) => categoriesFilter.includes(category.id)) : list;
  }, [catalogQuery.data, categoriesFilter]);

  const selected = categories.find((category) => category.id === selectedCategory) ?? categories[0];
  const providers = (providersQuery.data?.providers ?? []).filter((provider) => provider.category === selected?.id);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['configuration-providers', scope] });
    void queryClient.invalidateQueries({ queryKey: ['voice-status'] });
  };

  const testMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; message: string; latencyMs?: number }>(`${base}/providers/${id}/test`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      push({ tone: 'success', title: 'Connection succeeded', description: [result.message, result.latencyMs ? `${result.latencyMs}ms` : null].filter(Boolean).join(' · ') });
    },
    onError: (error) => {
      invalidate();
      push({ tone: 'error', title: 'Connection test failed', description: (error as Error).message });
    },
  });

  const patchMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api(`${base}/providers/${id}`, { method: 'PATCH', body }),
    onSuccess: () => invalidate(),
    onError: (error) => push({ tone: 'error', title: 'Could not update provider', description: (error as Error).message }),
  });

  const defaultMutation = useMutation({
    mutationFn: (id: string) => api(`${base}/providers/${id}/default`, { method: 'POST', body: {} }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Default provider selected', description: 'Operational requests in this category now use this provider first.' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not select default', description: (error as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`${base}/providers/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      invalidate();
      push({ tone: 'success', title: 'Configuration deleted' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not delete configuration', description: (error as Error).message }),
  });

  const saveMutation = useMutation({
    mutationFn: async ({ id, body }: { id?: string; body: Record<string, unknown> }) => {
      if (id) return api(`${base}/providers/${id}`, { method: 'PATCH', body });
      return api(`${base}/providers`, { method: 'POST', body });
    },
    onSuccess: (_result, variables) => {
      setModalOpen(false);
      setEditing(null);
      setForm(null);
      invalidate();
      push({
        tone: 'success',
        title: variables.id ? 'Configuration saved' : 'Provider configuration saved',
        description: variables.id ? 'Connection fields changed only when you edited them. Run a test before activating if connection fields changed.' : 'Run "Test connection" before activating it.',
      });
    },
    onError: (error) => setFormError((error as Error).message),
  });

  const openCreate = (custom = false) => {
    if (!selected) return;
    setEditing(null);
    setForm(emptyForm(selected, custom ? 'custom_rest' : undefined));
    setFormError(null);
    setModalOpen(true);
  };

  const openEdit = (provider: ConfigProvider) => {
    if (!selected) return;
    setEditing(provider);
    setForm(formFromProvider(selected, provider));
    setFormError(null);
    setModalOpen(true);
  };

  const changeAdapter = (adapter: string) => {
    if (!selected || !form) return;
    // Keep values for fields that exist in both adapters; apply new defaults.
    const next = emptyForm(selected, adapter);
    const kept: Record<string, any> = {};
    for (const field of selected.fields) {
      if (form.config[field.key] !== undefined) kept[field.key] = form.config[field.key];
    }
    setForm({ ...next, name: form.name, description: form.description, baseUrl: form.baseUrl, docsUrl: form.docsUrl, secrets: form.secrets, config: { ...next.config, ...kept } });
  };

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected || !form) return;
    setFormError(null);
    try {
      const name = form.name.trim();
      if (name.length < 2) throw new Error('Provider name must be at least 2 characters');
      const fields = selected.fields.filter((field) => applies(field, form.adapter));
      for (const field of fields) {
        if (!requiredFor(field, form.adapter)) continue;
        if (field.key === 'baseUrl') {
          if (!form.baseUrl.trim()) throw new Error(`${field.label} is required`);
          continue;
        }
        if (isSecretField(field)) {
          const saved = Boolean(editing?.secretHints?.[field.key]);
          if (!String(form.secrets[field.key] ?? '').trim() && !saved) throw new Error(`${field.label} is required`);
        } else if (form.config[field.key] === undefined || form.config[field.key] === null || String(form.config[field.key]).trim() === '') {
          throw new Error(`${field.label} is required`);
        }
      }
      const config: Record<string, any> = {};
      for (const field of fields) {
        if (isSecretField(field) || field.key === 'baseUrl') continue;
        const value = form.config[field.key];
        if (value === undefined || value === null || value === '') continue;
        if (field.type === 'multiselect' && Array.isArray(value) && !value.length) continue;
        config[field.key] = value;
      }
      const secrets: Record<string, string> = {};
      for (const [key, value] of Object.entries(form.secrets)) {
        if (value.trim()) secrets[key] = value.trim();
      }
      const headers: Record<string, string> = {};
      for (const row of form.headers) {
        const key = row.key.trim();
        if (!key) continue;
        if (row.value.trim()) headers[key] = row.value.trim();
      }
      // Entered header lines from the quick editor are merged in too.
      const extraHeaders = headersText.trim() ? parseHeaderLines(headersText) : {};
      Object.assign(headers, extraHeaders);
      const finalHeaderKeys = new Set(form.headers.filter((row) => row.key.trim() && row.value.trim()).map((row) => row.key.trim()));
      for (const key of Object.keys(extraHeaders)) finalHeaderKeys.add(key);
      const clearHeaderKeys = [...new Set([...form.clearHeaderKeys, ...(editing?.headerNames ?? []).filter((name) => !form.headers.some((row) => row.key === name) || !finalHeaderKeys.has(name))])].filter(
        (name) => !(form.headers.some((row) => row.key === name && row.value.trim()) || Object.prototype.hasOwnProperty.call(extraHeaders, name)),
      );
      const body = {
        category: selected.id,
        name,
        adapter: form.adapter,
        description: form.description.trim() || null,
        baseUrl: form.baseUrl.trim() || null,
        docsUrl: form.docsUrl.trim() || null,
        config,
        secrets,
        headers,
        clearSecretKeys: form.clearSecretKeys,
        clearHeaderKeys,
        capabilities: form.capabilities.split(',').map((value) => value.trim()).filter(Boolean),
      };
      saveMutation.mutate({ id: editing?.id, body });
    } catch (error) {
      setFormError((error as Error).message);
    }
  };

  if (catalogQuery.isError) {
    return (
      <Card>
        <CardBody className="text-[13px] text-danger">Could not load the configuration catalog: {(catalogQuery.error as Error).message}</CardBody>
      </Card>
    );
  }

  const fieldsForForm = selected && form ? selected.fields.filter((field) => applies(field, form.adapter) && field.key !== 'baseUrl') : [];
  const adapter = selected?.adapters.find((item) => item.id === form?.adapter);

  return (
    <div className="space-y-4">
      {catalogQuery.isLoading || !selected ? (
        <Card><CardBody><LoadingBlock lines={4} /></CardBody></Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
          <Card className="h-fit">
            <CardHeader title="Configuration areas" description="Choose a service category." />
            <CardBody className="max-h-[620px] space-y-1 overflow-y-auto p-2">
              {categories.map((category) => {
                const count = (providersQuery.data?.providers ?? []).filter((provider) => provider.category === category.id).length;
                return (
                  <button
                    key={category.id}
                    type="button"
                    onClick={() => setSelectedCategory(category.id)}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] transition-colors',
                      category.id === selected.id ? 'bg-primary text-on-primary' : 'text-muted hover:bg-elevated hover:text-fg',
                    )}
                  >
                    <span className="shrink-0">{CATEGORY_ICON[category.id] ?? <Settings2 className="h-4 w-4" />}</span>
                    <span className="min-w-0 flex-1 truncate">{category.label}</span>
                    {count ? <span className={cn('rounded-full px-1.5 text-[10px]', category.id === selected.id ? 'bg-on-primary/20' : 'bg-elevated text-muted')}>{count}</span> : null}
                  </button>
                );
              })}
            </CardBody>
          </Card>

          <div className="min-w-0 space-y-4">
            <Card>
              <CardHeader
                title={<span className="flex items-center gap-2">{CATEGORY_ICON[selected.id] ?? <Settings2 className="h-4 w-4" />}{selected.label}</span>}
                description={selected.description}
                action={
                  <div className="flex flex-wrap gap-1.5">
                    <Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => openCreate(false)}>
                      Configure manually
                    </Button>
                    <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => openCreate(true)}>
                      + Add Custom Provider
                    </Button>
                  </div>
                }
              />
              <CardBody className="space-y-3">
                <div className={cn('rounded-lg border px-3 py-2 text-[11.5px]', selected.runtime === 'wired' ? 'border-success/30 bg-success/5 text-muted' : 'border-line bg-elevated/40 text-muted')}>
                  <span className="font-medium text-fg">{selected.runtime === 'wired' ? 'Connected to runtime.' : 'Configuration and connection test.'}</span>{' '}
                  {selected.runtimeNote ?? 'This service has no Lumo runtime consumer yet. You can save credentials, test the real endpoint and add custom providers. Do not expect an agent feature to call it yet.'}
                </div>
                {providersQuery.isLoading ? (
                  <LoadingBlock lines={3} />
                ) : providers.length === 0 ? (
                  <EmptyState
                    icon={CATEGORY_ICON[selected.id] ?? <Settings2 className="h-5 w-5" />}
                    title={`No ${selected.label.toLowerCase()} provider configured`}
                    description={`Add a built-in provider or a custom provider. Required fields: ${selected.fields.filter((field) => requiredFor(field, selected.adapters[0]?.id ?? '')).map((field) => field.label).join(', ') || 'provider name and adapter'}. Secrets are encrypted on the server and never shown again.`}
                    action={
                      <div className="flex flex-wrap justify-center gap-2">
                        <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => openCreate(false)}>Configure manually</Button>
                        <Button variant="outline" icon={<Plus className="h-4 w-4" />} onClick={() => openCreate(true)}>+ Add Custom Provider</Button>
                      </div>
                    }
                  />
                ) : (
                  <div className="space-y-3">
                    {providers.map((provider) => {
                      const readOnly = scope === 'tenant' && provider.scope === 'platform';
                      const adapterLabel = selected.adapters.find((item) => item.id === provider.adapter)?.label ?? provider.adapter;
                      return (
                        <div key={provider.id} className="rounded-xl border border-line bg-elevated/25 p-3">
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <p className="text-[13.5px] font-semibold text-fg">{provider.name}</p>
                                <Badge tone="neutral">{adapterLabel}</Badge>
                                {provider.scope === 'platform' ? <Badge tone="accent">platform</Badge> : <Badge tone="neutral">organization</Badge>}
                                {provider.isDefault ? <Badge tone="success"><Star className="mr-1 h-3 w-3" /> default</Badge> : null}
                                <Badge tone={provider.status === 'operational' ? 'success' : provider.status === 'error' ? 'danger' : 'warning'}>
                                  {provider.status === 'operational' ? 'operational' : provider.status === 'error' ? 'test failed' : 'needs test'}
                                </Badge>
                                {!provider.isActive ? <Badge tone="neutral">inactive</Badge> : null}
                                {!provider.isEnabled ? <Badge tone="neutral">disabled</Badge> : null}
                              </div>
                              {provider.description ? <p className="mt-1 text-[12px] text-muted">{provider.description}</p> : null}
                              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
                                <span>Complete: {provider.completeness}%</span>
                                {provider.baseUrl ? <span className="max-w-[280px] truncate font-mono">{provider.baseUrl}</span> : null}
                                {provider.lastTestedAt ? <span>tested {timeAgo(provider.lastTestedAt)}</span> : null}
                                {provider.lastTestLatencyMs != null ? <span>{provider.lastTestLatencyMs}ms</span> : null}
                                {Object.entries(provider.secretHints ?? {}).map(([key, hint]) => (
                                  <span key={key} className="font-mono">{key}: {hint}</span>
                                ))}
                                {provider.headerNames?.length ? <span>headers: {provider.headerNames.join(', ')}</span> : null}
                              </div>
                              {provider.missingFields?.length ? (
                                <p className="mt-1 text-[11.5px] text-warning">Missing: {provider.missingFields.map((field) => field.label).join(', ')}</p>
                              ) : null}
                              {provider.lastTestStatus === 'error' && provider.lastTestError ? (
                                <p className="mt-2 flex items-start gap-1.5 rounded-md border border-danger/30 bg-danger/5 px-2 py-1.5 text-[11.5px] text-danger">
                                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" /> {provider.lastTestError}
                                </p>
                              ) : null}
                            </div>
                            {!readOnly ? (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  icon={<RefreshCw className="h-3.5 w-3.5" />}
                                  loading={testMutation.isPending && testMutation.variables === provider.id}
                                  onClick={() => testMutation.mutate(provider.id)}
                                >
                                  Test connection
                                </Button>
                                <Button
                                  size="sm"
                                  variant={provider.isActive ? 'ghost' : 'secondary'}
                                  icon={<Power className="h-3.5 w-3.5" />}
                                  disabled={patchMutation.isPending}
                                  onClick={() => patchMutation.mutate({ id: provider.id, body: { isActive: !provider.isActive } }, {
                                    onSuccess: () => {
                                      invalidate();
                                      push({ tone: 'success', title: provider.isActive ? 'Provider deactivated' : 'Provider activated' });
                                    },
                                  })}
                                >
                                  {provider.isActive ? 'Deactivate' : 'Activate'}
                                </Button>
                                {provider.isActive && provider.isEnabled && provider.lastTestStatus === 'ok' && !provider.isDefault ? (
                                  <Button size="sm" variant="ghost" icon={<Check className="h-3.5 w-3.5" />} onClick={() => defaultMutation.mutate(provider.id)}>
                                    Set default
                                  </Button>
                                ) : null}
                                <Button size="sm" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => openEdit(provider)}>
                                  Edit
                                </Button>
                                <Button size="sm" variant="ghost" onClick={() => patchMutation.mutate({ id: provider.id, body: { isEnabled: !provider.isEnabled } })}>
                                  {provider.isEnabled ? 'Disable' : 'Enable'}
                                </Button>
                                <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setPendingDelete(provider)}>
                                  Delete
                                </Button>
                              </div>
                            ) : (
                              <Badge tone="neutral">platform-managed (read only)</Badge>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-[11.5px] text-muted">
                  <span>You can add as many providers as you need in one category. Default selection decides which one runs first.</span>
                  <Button size="sm" variant="ghost" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => openCreate(false)}>Add another configuration</Button>
                </div>
              </CardBody>
            </Card>
          </div>
        </div>
      )}

      <Modal
        open={modalOpen && Boolean(selected && form)}
        onClose={() => { setModalOpen(false); setEditing(null); setForm(null); setHeadersText(''); setFormError(null); }}
        title={editing ? `Edit ${editing.name}` : selected ? `Configure ${selected.label}` : 'Configure provider'}
        description="Fields change with the selected provider type. Secrets are encrypted on the backend; only a masked hint is shown after saving."
        size="lg"
      >
        {selected && form ? (
          <form onSubmit={submit} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="cfg-name" className="mb-1.5 block text-[13px] font-medium text-fg">Provider name <span className="text-danger">*</span></label>
                <input id="cfg-name" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required minLength={2} maxLength={120} placeholder="Production STT" className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-sm text-fg outline-none focus:border-primary/70 focus:ring-4 focus:ring-primary/10" />
                <p className="mt-1.5 text-[11.5px] text-muted">How this configuration appears in the workspace. Names are unique per category.</p>
              </div>
              <div>
                <label htmlFor="cfg-adapter" className="mb-1.5 block text-[13px] font-medium text-fg">Provider type <span className="text-danger">*</span></label>
                <Select id="cfg-adapter" value={form.adapter} onChange={(event) => changeAdapter(event.target.value)}>
                  {selected.adapters.map((item) => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))}
                </Select>
                <p className="mt-1.5 text-[11.5px] text-muted">{adapter?.description}</p>
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="cfg-desc" className="mb-1.5 block text-[13px] font-medium text-fg">Description <span className="text-muted">(optional)</span></label>
                <input id="cfg-desc" value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="What this provider is used for" className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-sm text-fg outline-none focus:border-primary/70" />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              {selected.fields.some((field) => field.key === 'baseUrl' && applies(field, form.adapter)) || !['voice_processing', 'database', 'browser_automation', 'storage'].includes(selected.id) ? (
                <div className={selected.fields.some((field) => field.key === 'baseUrl' && requiredFor(field, form.adapter)) ? '' : 'sm:col-span-2'}>
                  <label htmlFor="cfg-base-url" className="mb-1.5 block text-[13px] font-medium text-fg">
                    Base URL / API endpoint
                    {selected.fields.some((field) => field.key === 'baseUrl' && requiredFor(field, form.adapter)) ? <span className="ml-0.5 text-danger">*</span> : <span className="text-muted"> (optional)</span>}
                  </label>
                  <input id="cfg-base-url" type="url" value={form.baseUrl} onChange={(event) => setForm({ ...form, baseUrl: event.target.value })} placeholder="https://api.example.com/v1" className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-sm text-fg outline-none focus:border-primary/70 focus:ring-4 focus:ring-primary/10" />
                  <p className="mt-1.5 text-[11.5px] text-muted">Used as the root URL. Known providers have a sensible default; override it for a proxy, self-hosted gateway or custom endpoint.</p>
                </div>
              ) : null}
              {['voice_processing', 'database', 'browser_automation'].includes(selected.id) ? (
                <div className="sm:col-span-2">
                  <label htmlFor="cfg-base-url" className="mb-1.5 block text-[13px] font-medium text-fg">Base URL / API endpoint <span className="text-muted">(optional)</span></label>
                  <input id="cfg-base-url" type="url" value={form.baseUrl} onChange={(event) => setForm({ ...form, baseUrl: event.target.value })} placeholder="https://api.example.com" className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-sm text-fg outline-none focus:border-primary/70" />
                  <p className="mt-1.5 text-[11.5px] text-muted">Only needed for an HTTP or custom adapter.</p>
                </div>
              ) : null}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              {fieldsForForm.map((field) => {
                const savedHint = editing?.secretHints?.[field.key];
                return <DynamicField key={`${field.key}-${form.adapter}`} field={field} adapter={form.adapter} form={form} setForm={(updater) => setForm((current) => (current ? updater(current) : current))} savedHint={savedHint} />;
              })}
            </div>

            <div className="rounded-xl border border-line bg-elevated/30 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div>
                  <p className="text-[13px] font-medium text-fg">Additional HTTP headers</p>
                  <p className="text-[11.5px] text-muted">Header values are encrypted like API keys. Leave a saved header blank to keep its current value.</p>
                </div>
              </div>
              <div className="space-y-2">
                {form.headers.map((row, index) => (
                  <div key={`${row.key}-${index}`} className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                    <input
                      value={row.key}
                      disabled={Boolean(row.saved)}
                      onChange={(event) => setForm({ ...form, headers: form.headers.map((item, i) => (i === index ? { ...item, key: event.target.value } : item)) })}
                      placeholder="Header name"
                      aria-label="Header name"
                      className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 text-[13px] text-fg outline-none disabled:opacity-70"
                    />
                    <input
                      value={row.value}
                      onChange={(event) => setForm({ ...form, headers: form.headers.map((item, i) => (i === index ? { ...item, value: event.target.value } : item)) })}
                      placeholder={row.saved ? `Saved (${editing?.headerHints?.[row.key] ?? 'masked'}) — blank keeps it` : 'Value'}
                      aria-label="Header value"
                      autoComplete="off"
                      className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 text-[13px] text-fg outline-none"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label="Remove header"
                      onClick={() => {
                        const removed = form.headers[index];
                        setForm({
                          ...form,
                          headers: form.headers.filter((_, i) => i !== index),
                          clearHeaderKeys: removed?.key ? [...new Set([...form.clearHeaderKeys, removed.key])] : form.clearHeaderKeys,
                        });
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
                <Button type="button" size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setForm({ ...form, headers: [...form.headers, { key: '', value: '' }] })}>
                  Add header
                </Button>
                <div>
                  <label htmlFor="cfg-headers-text" className="mb-1 block text-[11.5px] text-muted">Or paste extra headers (one per line, <span className="font-mono">Name: value</span>)</label>
                  <Textarea id="cfg-headers-text" rows={2} value={headersText} onChange={(event) => setHeadersText(event.target.value)} placeholder="X-Custom-Header: value" className="font-mono text-[12px]" />
                </div>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="cfg-docs" className="mb-1.5 block text-[13px] font-medium text-fg">Documentation URL <span className="text-muted">(optional)</span></label>
                <input id="cfg-docs" type="url" value={form.docsUrl} onChange={(event) => setForm({ ...form, docsUrl: event.target.value })} placeholder="https://docs.example.com" className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-sm text-fg outline-none focus:border-primary/70" />
              </div>
              <div>
                <label htmlFor="cfg-caps" className="mb-1.5 block text-[13px] font-medium text-fg">Capabilities <span className="text-muted">(optional)</span></label>
                <input id="cfg-caps" value={form.capabilities} onChange={(event) => setForm({ ...form, capabilities: event.target.value })} placeholder="transcribe, translate, timestamps" className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-sm text-fg outline-none focus:border-primary/70" />
                <p className="mt-1.5 text-[11.5px] text-muted">Comma-separated labels. These do not enable runtime features by themselves.</p>
              </div>
            </div>

            {editing ? (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-elevated/30 px-3 py-2 text-[11.5px] text-muted">
                <span>Last test: {editing.lastTestStatus === 'ok' ? 'passed' : editing.lastTestStatus === 'error' ? 'failed' : 'not tested'} {editing.lastTestedAt ? `· ${formatDateTime(editing.lastTestedAt)}` : ''}</span>
                {Object.entries(editing.secretHints ?? {}).map(([key, hint]) => (
                  <span key={key} className="font-mono">{key} {hint}</span>
                ))}
              </div>
            ) : null}

            {formError ? (
              <p className="flex items-start gap-1.5 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger" role="alert">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {formError}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
              <p className="text-[11.5px] text-muted">Saving does not mark the provider as operational. Run a real connection test, then activate it.</p>
              <div className="flex gap-2">
                <Button type="button" variant="ghost" onClick={() => { setModalOpen(false); setEditing(null); setForm(null); setFormError(null); }}>Cancel</Button>
                <Button type="submit" variant="primary" loading={saveMutation.isPending}>{editing ? 'Save configuration' : 'Save configuration'}</Button>
              </div>
            </div>
          </form>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Delete ${pendingDelete?.name ?? 'configuration'}?`}
        description="Requests that used this provider will fall back to another operational provider or fail with a clear error. This cannot be undone."
        confirmLabel="Delete configuration"
      />
    </div>
  );
}

/** Tenant configuration page. */
export default function ConfigurationPage() {
  const [params] = useSearchParams();
  const category = params.get('category') ?? undefined;
  const { can } = useAuth();
  return (
    <div className="space-y-5">
      <PageHeader
        title="Service configuration"
        description="Configure AI-adjacent services and external APIs. Pick a known provider or add a custom provider with your own endpoint, credentials, headers and parameters."
        actions={can('provider.write') ? <Badge tone="accent">Changes are audited</Badge> : <Badge tone="neutral">Read only</Badge>}
      />
      <ConfigurationManager scope="tenant" initialCategory={category} />
    </div>
  );
}

/** Platform-owner configuration page. */
export function AdminConfigurationPage() {
  const { me } = useAuth();
  if (!me?.user?.isPlatformAdmin) {
    return (
      <Card>
        <CardBody className="text-[13px] text-muted">Platform configuration is restricted to platform administrators.</CardBody>
      </Card>
    );
  }
  return (
    <div className="space-y-5">
      <PageHeader
        title="Platform configuration"
        description="Manage platform-wide providers and global defaults. Tenant-owned credentials and secrets are never visible here."
      />
      <AdminTabs active="configuration" />
      <ConfigurationManager scope="platform" initialCategory="stt" />
    </div>
  );
}
