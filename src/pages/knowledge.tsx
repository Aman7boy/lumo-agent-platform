import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  FolderOpen,
  Globe,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  Upload,
} from 'lucide-react';
import { api, formatBytes, timeAgo } from '../lib/api';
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
  Table,
  Td,
  Textarea,
  Th,
  Tabs,
  cn,
  statusTone,
  useToast,
} from '../components/ui';

interface Source {
  id: string;
  name: string;
  description: string | null;
  type: string;
  status: string;
  chunkCount: number;
  sizeBytes: number;
  error: string | null;
  createdAt: string;
  documentCount: number;
  agentCount: number;
}

interface EmbeddingStatus {
  mode: string;
  providerId?: string | null;
  model?: string | null;
  ready?: boolean;
  label?: string | null;
  detail?: string | null;
}

interface KnowledgeResponse {
  sources: Source[];
  stats: { sources?: number; chunks?: number; documents?: number; [key: string]: number | undefined };
  embedding: EmbeddingStatus;
}

interface SearchHit {
  sourceId?: string;
  sourceName?: string;
  name?: string;
  content?: string;
  text?: string;
  score?: number;
  similarity?: number;
}

const TYPE_ICON: Record<string, typeof FileText> = {
  file: FileText,
  url: Globe,
  text: FileText,
  website: Globe,
};

export default function KnowledgePage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [tab, setTab] = useState<'sources' | 'search' | 'settings'>('sources');
  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<'file' | 'url' | 'text'>('file');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Source | null>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);

  const { data, isLoading, error, refetch } = useQuery<KnowledgeResponse>({
    queryKey: ['knowledge'],
    queryFn: () => api('/knowledge'),
  });

  const { data: providers } = useQuery<{ providers: { id: string; name: string }[] }>({
    queryKey: ['providers'],
    queryFn: () => api('/providers'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['knowledge'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const addMutation = useMutation({
    mutationFn: async () => {
      if (addMode === 'file') {
        if (!file) throw new Error('Choose a file to upload');
        const formData = new FormData();
        formData.append('file', file);
        if (name.trim()) formData.append('description', name.trim());
        return api('/knowledge/upload', { method: 'POST', formData });
      }
      if (addMode === 'url') {
        if (!url.trim()) throw new Error('Enter a website URL');
        return api('/knowledge/url', { method: 'POST', body: { url: url.trim(), name: name.trim() || undefined } });
      }
      if (!text.trim()) throw new Error('Paste some text');
      return api('/knowledge/text', {
        method: 'POST',
        body: { name: name.trim() || 'Untitled note', text: text.trim() },
      });
    },
    onSuccess: () => {
      setAddOpen(false);
      setName('');
      setUrl('');
      setText('');
      setFile(null);
      invalidate();
      push({ tone: 'success', title: 'Source added', description: 'Processing and indexing run on the server.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not add source', description: (err as Error).message }),
  });

  const reindexMutation = useMutation({
    mutationFn: (id: string) => api(`/knowledge/${id}/reindex`, { method: 'POST', body: {} }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Reindex queued' });
    },
    onError: (err) => push({ tone: 'error', title: 'Reindex failed', description: (err as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/knowledge/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      invalidate();
      push({ tone: 'success', title: 'Source deleted' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const embeddingMutation = useMutation({
    mutationFn: (body: { providerId: string | null; model: string | null }) =>
      api('/knowledge/embedding/config', { method: 'PATCH', body }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Embedding provider updated' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update embeddings', description: (err as Error).message }),
  });

  const searchMutation = useMutation({
    mutationFn: (term: string) => api<{ results: SearchHit[] }>('/knowledge/search', { method: 'POST', body: { query: term } }),
    onSuccess: (result) => setHits(result.results ?? []),
    onError: (err) => push({ tone: 'error', title: 'Search failed', description: (err as Error).message }),
  });

  const sources = data?.sources ?? [];
  const stats = data?.stats ?? {};
  const embedding = data?.embedding;
  const failed = useMemo(() => sources.filter((source) => source.status === 'error').length, [sources]);

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Knowledge base"
        description="Documents, websites and notes indexed for retrieval. Agents only use the sources you attach to them."
        actions={
          can('knowledge.write') ? (
            <Button variant="primary" icon={<Upload className="h-4 w-4" />} onClick={() => setAddOpen(true)}>
              Add source
            </Button>
          ) : null
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Sources" value={stats.sources ?? sources.length} icon={<FolderOpen className="h-4 w-4" />} />
        <StatCard label="Chunks" value={stats.chunks ?? 0} hint="Embedded passages" />
        <StatCard label="Failed" value={failed} hint="Extraction or indexing errors" />
        <StatCard
          label="Embeddings"
          value={embedding?.mode === 'provider' ? 'Provider' : 'Built-in'}
          hint={embedding?.model ?? embedding?.label ?? embedding?.detail ?? 'Built-in vectors'}
        />
      </div>

      {failed > 0 ? (
        <div className="flex items-start gap-2.5 rounded-lg border border-danger/30 bg-danger/5 px-4 py-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
          <p className="text-[12.5px] text-fg">
            {failed} source{failed === 1 ? '' : 's'} failed to process. Open the source and retry, or check the upload format.
          </p>
        </div>
      ) : null}

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'sources', label: 'Sources', badge: sources.length },
          { id: 'search', label: 'Test retrieval' },
          { id: 'settings', label: 'Embeddings' },
        ]}
      />

      {tab === 'sources' ? (
        <Card>
          <CardBody className="p-0">
            {isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={4} />
              </div>
            ) : sources.length === 0 ? (
              <EmptyState
                icon={<FolderOpen className="h-5 w-5" />}
                title="No knowledge yet"
                description="Upload a PDF, Word document, spreadsheet or text file, or index a website. Processing happens on the server."
                action={
                  can('knowledge.write') ? (
                    <Button variant="primary" icon={<Upload className="h-4 w-4" />} onClick={() => setAddOpen(true)}>
                      Add your first source
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Source</Th>
                    <Th>Type</Th>
                    <Th>Status</Th>
                    <Th>Chunks</Th>
                    <Th>Size</Th>
                    <Th>Agents</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {sources.map((source) => {
                    const Icon = TYPE_ICON[source.type] ?? FileText;
                    return (
                      <tr key={source.id}>
                        <Td>
                          <div className="flex items-start gap-2">
                            <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />
                            <div className="min-w-0">
                              <p className="truncate text-[13px] font-medium text-fg">{source.name}</p>
                              {source.error ? (
                                <p className="mt-0.5 max-w-md truncate text-[11px] text-danger">{source.error}</p>
                              ) : (
                                <p className="mt-0.5 text-[11px] text-muted">
                                  {source.documentCount} document{source.documentCount === 1 ? '' : 's'} · {timeAgo(source.createdAt)}
                                </p>
                              )}
                            </div>
                          </div>
                        </Td>
                        <Td className="capitalize text-muted">{source.type}</Td>
                        <Td>
                          <Badge tone={statusTone(source.status)}>{source.status}</Badge>
                        </Td>
                        <Td className="font-mono">{source.chunkCount}</Td>
                        <Td className="font-mono text-muted">{formatBytes(source.sizeBytes)}</Td>
                        <Td className="font-mono text-muted">{source.agentCount}</Td>
                        <Td>
                          <div className="flex justify-end gap-1">
                            {can('knowledge.write') ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={<RefreshCw className={cn('h-3.5 w-3.5', reindexMutation.isPending && 'animate-spin')} />}
                                onClick={() => reindexMutation.mutate(source.id)}
                              >
                                Reindex
                              </Button>
                            ) : null}
                            {can('knowledge.delete') ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={<Trash2 className="h-3.5 w-3.5" />}
                                onClick={() => setPendingDelete(source)}
                              >
                                Delete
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

      {tab === 'search' ? (
        <Card>
          <CardHeader title="Test retrieval" description="Runs the same hybrid retrieval the chat engine uses." />
          <CardBody className="space-y-3">
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (query.trim()) searchMutation.mutate(query.trim());
              }}
            >
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                <Input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Ask something your documents should answer…"
                  className="pl-9"
                />
              </div>
              <Button type="submit" variant="primary" loading={searchMutation.isPending}>
                Search
              </Button>
            </form>
            {searchMutation.isError ? <ErrorState error={searchMutation.error} /> : null}
            {hits.length === 0 && searchMutation.isSuccess ? (
              <p className="py-6 text-center text-[12.5px] text-muted">No chunks matched. Try different wording.</p>
            ) : null}
            <div className="space-y-2">
              {hits.map((hit, index) => (
                <div key={`${hit.sourceId ?? index}-${index}`} className="rounded-lg border border-line bg-elevated/40 px-3 py-2.5">
                  <div className="flex items-center gap-2 text-[11px] text-muted">
                    <CheckCircle2 className="h-3 w-3" />
                    <span className="font-medium text-fg">{hit.sourceName ?? hit.name ?? 'Source'}</span>
                    {hit.score !== undefined || hit.similarity !== undefined ? (
                      <span className="ml-auto font-mono">
                        score {Number(hit.score ?? hit.similarity ?? 0).toFixed(3)}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-fg/90">
                    {hit.content ?? hit.text ?? ''}
                  </p>
                </div>
              ))}
            </div>
          </CardBody>
        </Card>
      ) : null}

      {tab === 'settings' ? (
        <Card>
          <CardHeader
            title="Embedding provider"
            description="Retrieval uses embeddings. The built-in provider needs no credentials; a configured provider gives higher-quality vectors."
          />
          <CardBody className="space-y-4">
            <div className="flex items-center gap-2">
              <Badge tone={embedding?.mode === 'provider' ? 'success' : 'neutral'}>
                {embedding?.mode === 'provider' ? 'Provider embeddings' : 'Built-in embeddings'}
              </Badge>
              {embedding?.model ? <Badge tone="neutral" className="font-mono text-[10px]">{embedding.model}</Badge> : null}
              {embedding?.detail || embedding?.label ? <span className="text-[12px] text-muted">{embedding.detail ?? embedding.label}</span> : null}
            </div>
            <form
              className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
              onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const providerId = (form.elements.namedItem('providerId') as HTMLSelectElement).value;
                const model = (form.elements.namedItem('model') as HTMLInputElement).value;
                embeddingMutation.mutate({ providerId: providerId || null, model: model.trim() || null });
              }}
            >
              <Field label="Provider">
                <Select name="providerId" defaultValue={embedding?.providerId ?? ''}>
                  <option value="">Built-in (no credentials)</option>
                  {(providers?.providers ?? []).map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Model" hint="optional">
                <Input name="model" defaultValue={embedding?.model ?? ''} placeholder="text-embedding-3-small" />
              </Field>
              <Button type="submit" variant="primary" loading={embeddingMutation.isPending} icon={<Settings2 className="h-4 w-4" />}>
                Save
              </Button>
            </form>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-elevated/30 px-3 py-2.5">
              <p className="text-[12px] text-muted">
                Need a custom or non-OpenAI embedding provider? Add it in Service configuration. A configured, tested default embedding provider is used automatically when no legacy provider is selected above.
              </p>
              <Button size="sm" variant="outline" onClick={() => { window.location.href = '/app/configuration?category=embeddings'; }}>Configure embeddings</Button>
            </div>
          </CardBody>
        </Card>
      ) : null}

      <Modal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add knowledge source"
        description="Files are stored privately, processed on the server and chunked for retrieval."
        footer={
          <>
            <Button variant="ghost" onClick={() => setAddOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" loading={addMutation.isPending} onClick={() => addMutation.mutate()}>
              Add source
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Tabs
            value={addMode}
            onChange={setAddMode}
            tabs={[
              { id: 'file', label: 'Upload file' },
              { id: 'url', label: 'Website' },
              { id: 'text', label: 'Text' },
            ]}
          />
          {addMode === 'file' ? (
            <Field label="File" description="PDF, DOCX, TXT, CSV, XLSX and Markdown are supported.">
              <input
                ref={fileInput}
                type="file"
                accept=".pdf,.docx,.txt,.md,.csv,.xlsx,.xls,.json"
                onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                className="block w-full cursor-pointer rounded-lg border border-line bg-surface px-3 py-2 text-[13px] text-fg file:mr-3 file:rounded-md file:border-0 file:bg-primary file:px-3 file:py-1.5 file:text-[12px] file:font-medium file:text-ink"
              />
            </Field>
          ) : addMode === 'url' ? (
            <Field label="Website URL">
              <Input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/docs" />
            </Field>
          ) : (
            <Field label="Text">
              <Textarea rows={8} value={text} onChange={(event) => setText(event.target.value)} placeholder="Paste reference material…" />
            </Field>
          )}
          {addMode !== 'file' ? (
            <Field label="Name" hint="optional">
              <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="Product handbook" />
            </Field>
          ) : null}
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Delete ${pendingDelete?.name ?? 'source'}?`}
        description="The source, its documents and every indexed chunk are removed. Agents that used it will lose this knowledge."
        confirmLabel="Delete source"
      />
    </div>
  );
}
