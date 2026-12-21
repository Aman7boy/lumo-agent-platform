import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileText,
  Globe2,
  Loader2,
  RefreshCw,
  ScanText,
  Search,
  Settings2,
  Table2,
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
  Modal,
  PageHeader,
  Select,
  StatCard,
  Tabs,
  Textarea,
  cn,
  useToast,
} from '../components/ui';

// Only languages with an installed Tesseract model can be selected for OCR.
// Afaan Oromoo has no Tesseract model, so it is filter-only (detection).
const LANGUAGES = [
  { code: '', label: 'Any language' },
  { code: 'eng', label: 'English' },
  { code: 'amh', label: 'Amharic' },
  { code: 'tir', label: 'Tigrinya' },
];

const DETECTED_ONLY_LANGUAGES = [{ code: 'orm', label: 'Afaan Oromoo (detected only, no OCR model)' }];

const CATEGORIES = [
  'invoice',
  'receipt',
  'contract',
  'identity_document',
  'application_form',
  'business_document',
  'financial_statement',
  'letter',
  'report',
  'other',
];

interface DocumentSummary {
  id: string;
  name: string;
  mimeType: string | null;
  sizeBytes: number;
  status: string;
  format: string | null;
  language: string | null;
  detectedLanguage: string | null;
  languageConfidence: number | null;
  script: string | null;
  mixedLanguage: boolean;
  languageOverride: string | null;
  pageCount: number;
  ocrProvider: string | null;
  processingMs: number | null;
  classification: string | null;
  classificationLabel: string | null;
  failureCode: string | null;
  statusError: string | null;
  source: string;
  reviewedAt: string | null;
  createdAt: string;
}

interface FieldValue {
  name: string;
  value: string | null;
  originalText: string | null;
  pageNumber: number | null;
  confidence: number | null;
  method: string;
  reviewStatus: string;
}

interface DocumentDetail {
  document: DocumentSummary;
  pages: { pageNumber: number; text: string; charCount: number; ocrUsed: boolean; ocrConfidence: number | null; language: string | null }[];
  fields: FieldValue[];
  tables: { pageNumber: number; headers: string[]; rows: string[][]; method: string }[];
  codes: { format: string; text: string; pageNumber: number; kind: string }[];
  codeWarnings: string[];
  summary: string | null;
  events: { stage: string; level: string; message: string; created_at: string }[];
}

interface OcrSettings {
  enabled: boolean;
  primaryProvider: string;
  fallbackProvider: string;
  automaticTelegram: boolean;
  languages: string[];
  defaultLanguage: string | null;
  maxFileMb: number;
  maxPdfPages: number;
  autoClassify: boolean;
  autoExtract: boolean;
  requireReview: boolean;
  visionProviderId: string | null;
  visionModel: string | null;
  visionLanguages: string[];
}

interface Capabilities {
  settings: OcrSettings;
  providers: { id: string; label: string; available: boolean; external: boolean; languages: string[]; formats: string[]; configHint: string | null }[];
  languages: { code: string; label: string; available: boolean; tesseractModel: boolean; script: string; installedBytes: number | null; note: string }[];
  engine?: { engine: { name: string; version: string | null; available: boolean }; ocrLanguages: string[]; tessdata: { directory: string; fileCount: number } };
  categories: { value: string; label: string }[];
}

function statusLabel(status: string): string {
  return status.replace(/_/g, ' ').replace(/^\w/, (char) => char.toUpperCase());
}

function statusBadgeTone(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'ready') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'review_required') return 'warning';
  if (
    ['queued', 'validating', 'extracting', 'ocr_processing', 'language_detection', 'normalizing', 'classifying', 'structured_extraction', 'indexing'].includes(status)
  ) {
    return 'warning';
  }
  return 'neutral';
}

export default function DocumentsPage() {
  const { can } = useAuth();
  const { push } = useToast();
  const queryClient = useQueryClient();
  const [filters, setFilters] = useState({ query: '', status: '', language: '', category: '', source: '' });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DocumentSummary | null>(null);
  const [uploadLanguage, setUploadLanguage] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const listQuery = useQuery<{ documents: DocumentSummary[]; total: number }>({
    queryKey: ['documents', filters],
    queryFn: () => {
      const params = new URLSearchParams();
      Object.entries(filters).forEach(([key, value]) => {
        if (value) params.set(key, value);
      });
      return api(`/documents?${params.toString()}`);
    },
    refetchInterval: 8000,
  });

  const statsQuery = useQuery<any>({ queryKey: ['documents-stats'], queryFn: () => api('/documents/stats'), refetchInterval: 15000 });
  const capabilitiesQuery = useQuery<Capabilities>({ queryKey: ['documents-capabilities'], queryFn: () => api('/documents/capabilities') });
  const detailQuery = useQuery<DocumentDetail>({
    queryKey: ['document', selectedId],
    queryFn: () => api(`/documents/${selectedId}`),
    enabled: Boolean(selectedId),
    refetchInterval: (query) => {
      const status = query.state.data?.document.status;
      return status && !['ready', 'failed', 'review_required'].includes(status) ? 3000 : false;
    },
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['documents'] });
    void queryClient.invalidateQueries({ queryKey: ['documents-stats'] });
    if (selectedId) void queryClient.invalidateQueries({ queryKey: ['document', selectedId] });
  };

  const uploadMutation = useMutation({
    mutationFn: async () => {
      if (!uploadFile) throw new Error('Choose a document first');
      const form = new FormData();
      form.append('file', uploadFile);
      if (uploadLanguage) form.append('language', uploadLanguage);
      return api('/documents/upload', { method: 'POST', formData: form });
    },
    onSuccess: (result: any) => {
      push({ title: 'Document queued', description: `${result.format?.toUpperCase() ?? 'File'} accepted for processing.`, tone: 'success' });
      setUploadOpen(false);
      setUploadFile(null);
      setUploadLanguage('');
      invalidate();
      if (result.id) setSelectedId(result.id);
    },
    onError: (error: Error) => push({ title: 'Upload failed', description: error.message, tone: 'error' }),
  });

  const settingsMutation = useMutation({
    mutationFn: (patch: Partial<OcrSettings>) => api('/documents/settings', { method: 'PATCH', body: patch }),
    onSuccess: () => {
      push({ title: 'Document settings saved', tone: 'success' });
      setSettingsOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['documents-capabilities'] });
    },
    onError: (error: Error) => push({ title: 'Could not save settings', description: error.message, tone: 'error' }),
  });

  const reprocessMutation = useMutation({
    mutationFn: (id: string) => api(`/documents/${id}/reprocess`, { method: 'POST', body: {} }),
    onSuccess: () => {
      push({ title: 'Reprocessing queued', tone: 'success' });
      invalidate();
    },
    onError: (error: Error) => push({ title: 'Could not reprocess', description: error.message, tone: 'error' }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/documents/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      push({ title: 'Document deleted', tone: 'success' });
      setDeleteTarget(null);
      if (selectedId === deleteTarget?.id) setSelectedId(null);
      invalidate();
    },
    onError: (error: Error) => push({ title: 'Could not delete', description: error.message, tone: 'error' }),
  });

  const stats = statsQuery.data;
  const documents = listQuery.data?.documents ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Document intelligence"
        title="Documents & OCR"
        description="Extract text and structured data from PDFs, scans and images in English, Amharic and Tigrinya. Originals stay private; extracted text and fields are searchable."
        actions={
          <>
            {can('provider.read') ? (
              <Button variant="ghost" icon={<Settings2 className="h-4 w-4" />} onClick={() => { window.location.href = '/app/configuration?category=ocr'; }}>
                Configure OCR providers
              </Button>
            ) : null}
            {can('org.update') ? (
              <Button variant="secondary" icon={<Settings2 className="h-4 w-4" />} onClick={() => setSettingsOpen(true)}>
                Settings
              </Button>
            ) : null}
            {can('document.write') ? (
              <Button variant="primary" icon={<Upload className="h-4 w-4" />} onClick={() => setUploadOpen(true)}>
                Upload document
              </Button>
            ) : null}
          </>
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <StatCard label="Documents" value={stats?.total ?? 0} icon={<FileText className="h-4 w-4" />} />
        <StatCard label="Ready" value={stats?.ready ?? 0} hint="Extraction completed" icon={<CheckCircle2 className="h-4 w-4" />} />
        <StatCard label="Processing" value={stats?.processing ?? 0} hint="Queued or running" icon={<Loader2 className="h-4 w-4" />} />
        <StatCard label="Needs review" value={stats?.reviewRequired ?? 0} hint="Low confidence or review required" icon={<AlertTriangle className="h-4 w-4" />} />
        <StatCard label="Failed" value={stats?.failed ?? 0} hint="Retry from the document view" icon={<AlertTriangle className="h-4 w-4" />} />
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
        <Card>
          <CardHeader
            title="Library"
            description={listQuery.data ? `${listQuery.data.total} document${listQuery.data.total === 1 ? '' : 's'} in this workspace` : 'Loading documents'}
            action={
              <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => listQuery.refetch()}>
                Refresh
              </Button>
            }
          />
          <CardBody className="space-y-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
              <Input
                value={filters.query}
                onChange={(event) => setFilters((current) => ({ ...current, query: event.target.value }))}
                placeholder="Search filenames and extracted text"
                className="pl-9"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Select value={filters.status} onChange={(event) => setFilters((current) => ({ ...current, status: event.target.value }))}>
                <option value="">Any status</option>
                <option value="ready">Ready</option>
                <option value="review_required">Needs review</option>
                <option value="failed">Failed</option>
                <option value="queued">Queued</option>
                <option value="processing">Processing</option>
              </Select>
              <Select value={filters.language} onChange={(event) => setFilters((current) => ({ ...current, language: event.target.value }))}>
                {[...LANGUAGES, ...DETECTED_ONLY_LANGUAGES].map((language) => (
                  <option key={language.code} value={language.code}>
                    {language.label}
                  </option>
                ))}
              </Select>
              <Select value={filters.category} onChange={(event) => setFilters((current) => ({ ...current, category: event.target.value }))}>
                <option value="">Any category</option>
                {CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {statusLabel(category)}
                  </option>
                ))}
              </Select>
              <Select value={filters.source} onChange={(event) => setFilters((current) => ({ ...current, source: event.target.value }))}>
                <option value="">Any source</option>
                <option value="upload">Upload</option>
                <option value="telegram">Telegram</option>
                <option value="api">API</option>
              </Select>
            </div>

            {listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => listQuery.refetch()} /> : null}
            {!listQuery.isLoading && documents.length === 0 ? (
              <EmptyState
                icon={<ScanText className="h-5 w-5" />}
                title="No documents yet"
                description="Upload a PDF, image, DOCX, XLSX, CSV or TXT file, or connect Telegram with automatic processing enabled."
                action={
                  can('document.write') ? (
                    <Button variant="primary" icon={<Upload className="h-4 w-4" />} onClick={() => setUploadOpen(true)}>
                      Upload document
                    </Button>
                  ) : undefined
                }
              />
            ) : null}
            <div className="divide-y divide-line/70">
              {documents.map((doc) => (
                <button
                  key={doc.id}
                  onClick={() => setSelectedId(doc.id)}
                  className={cn(
                    'flex w-full items-start gap-3 py-2.5 text-left transition-colors hover:bg-elevated/60',
                    selectedId === doc.id ? 'bg-primary/5' : '',
                  )}
                >
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-muted">
                    <FileText className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-fg">{doc.name}</span>
                      {doc.source === 'telegram' ? <Badge tone="accent">Telegram</Badge> : null}
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted">
                      <Badge tone={statusBadgeTone(doc.status)}>{statusLabel(doc.status)}</Badge>
                      <span>{doc.format?.toUpperCase() ?? 'FILE'}</span>
                      <span>·</span>
                      <span>{formatBytes(doc.sizeBytes)}</span>
                      <span>·</span>
                      <span>{doc.pageCount || 1}p</span>
                      {doc.language ? <span>· {doc.language.toUpperCase()}</span> : null}
                      <span>· {timeAgo(doc.createdAt)}</span>
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </CardBody>
        </Card>

        <div className="min-w-0">
          {selectedId && detailQuery.data ? (
            <DocumentDetailView
              detail={detailQuery.data}
              refreshing={detailQuery.isFetching}
              canWrite={can('document.write')}
              canDelete={can('document.delete')}
              onReprocess={() => reprocessMutation.mutate(selectedId)}
              onDelete={() => setDeleteTarget(detailQuery.data.document)}
              onSaved={invalidate}
              onClose={() => setSelectedId(null)}
            />
          ) : (
            <Card>
              <CardBody>
                <EmptyState
                  icon={<FileText className="h-5 w-5" />}
                  title="Select a document"
                  description="Open a document to read extracted text, review structured fields and correct the detected language."
                />
              </CardBody>
            </Card>
          )}
        </div>
      </div>

      <UploadModal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        file={uploadFile}
        setFile={setUploadFile}
        language={uploadLanguage}
        setLanguage={setUploadLanguage}
        fileRef={fileRef}
        loading={uploadMutation.isPending}
        onUpload={() => uploadMutation.mutate()}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        capabilities={capabilitiesQuery.data}
        loading={settingsMutation.isPending}
        onSave={(patch) => settingsMutation.mutate(patch)}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
        title="Delete this document?"
        description="The original file, extracted text and structured results will be removed permanently. This cannot be undone."
        confirmLabel="Delete document"
        loading={deleteMutation.isPending}
      />
    </div>
  );
}

function DocumentDetailView({
  detail,
  refreshing,
  canWrite,
  canDelete,
  onReprocess,
  onDelete,
  onSaved,
  onClose,
}: {
  detail: DocumentDetail;
  refreshing: boolean;
  canWrite: boolean;
  canDelete: boolean;
  onReprocess: () => void;
  onDelete: () => void;
  onSaved: () => void;
  onClose: () => void;
}) {
  const { push } = useToast();
  const [tab, setTab] = useState<'text' | 'fields' | 'tables' | 'codes' | 'events'>('text');
  const [page, setPage] = useState(1);
  const [languageOverride, setLanguageOverride] = useState(detail.document.languageOverride ?? '');
  const [classification, setClassification] = useState(detail.document.classification ?? '');
  const [pageDraft, setPageDraft] = useState('');
  const [fieldDraft, setFieldDraft] = useState<Record<string, string>>({});

  const currentPage = useMemo(
    () => detail.pages.find((item) => item.pageNumber === page) ?? detail.pages[0],
    [detail.pages, page],
  );

  useEffect(() => {
    setLanguageOverride(detail.document.languageOverride ?? '');
    setClassification(detail.document.classification ?? '');
  }, [detail.document.languageOverride, detail.document.classification]);

  useEffect(() => {
    setPageDraft(currentPage?.text ?? '');
  }, [currentPage?.pageNumber, currentPage?.text]);

  useEffect(() => {
    setFieldDraft(Object.fromEntries(detail.fields.map((field) => [field.name, field.value ?? ''])));
  }, [detail.fields]);

  const reviewMutation = useMutation({
    mutationFn: (patch: any) => api(`/documents/${detail.document.id}/review`, { method: 'PATCH', body: patch }),
    onSuccess: () => {
      push({ title: 'Changes saved', tone: 'success' });
      onSaved();
    },
    onError: (error: Error) => push({ title: 'Could not save changes', description: error.message, tone: 'error' }),
  });

  const document = detail.document;
  const isImage = document.mimeType?.startsWith('image/') ?? false;

  return (
    <Card>
      <CardHeader
        title={<span className="break-all">{document.name}</span>}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={statusBadgeTone(document.status)}>{statusLabel(document.status)}</Badge>
            <span>{document.format?.toUpperCase() ?? 'FILE'}</span>
            <span>·</span>
            <span>{formatBytes(document.sizeBytes)}</span>
            <span>· {document.pageCount || 1} page{(document.pageCount || 1) === 1 ? '' : 's'}</span>
            {document.ocrProvider ? <span>· OCR: {document.ocrProvider}</span> : null}
            {document.processingMs ? <span>· {(document.processingMs / 1000).toFixed(1)}s</span> : null}
            {refreshing ? <Loader2 className="h-3 w-3 animate-spin text-muted" /> : null}
          </span>
        }
        action={
          <div className="flex items-center gap-2">
            <a
              href={`/api/documents/${document.id}/download`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line px-3 text-[13px] font-medium text-fg hover:bg-elevated"
            >
              <Download className="h-3.5 w-3.5" /> Open original
            </a>
            {canWrite ? (
              <Button size="sm" variant="secondary" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={onReprocess}>
                Reprocess
              </Button>
            ) : null}
            {canDelete ? (
              <Button size="sm" variant="ghost" className="text-danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={onDelete}>
                Delete
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={onClose}>
              Close
            </Button>
          </div>
        }
      />

      {document.status === 'failed' ? (
        <div className="flex items-start gap-2 border-b border-danger/20 bg-danger/5 px-5 py-3 text-[13px] text-danger">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <strong>{document.failureCode ?? 'FAILED'}:</strong> {document.statusError ?? 'Processing failed.'}
          </span>
        </div>
      ) : null}

      <CardBody className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Detected language">
            <Select
              value={languageOverride}
              onChange={(event) => setLanguageOverride(event.target.value)}
              disabled={!canWrite}
            >
              <option value="">{document.detectedLanguage ? `Detected: ${document.detectedLanguage.toUpperCase()}` : 'Not determined'}</option>
              {LANGUAGES.filter((language) => language.code).map((language) => (
                <option key={language.code} value={language.code}>
                  {language.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Script">
            <div className="flex h-10 items-center gap-2 rounded-lg border border-line bg-surface px-3 text-[13px] text-fg">
              <Globe2 className="h-3.5 w-3.5 text-muted" />
              {document.script ?? 'Unknown'}
              {document.mixedLanguage ? <Badge tone="accent">Mixed</Badge> : null}
              {document.languageConfidence !== null ? <span className="text-[11px] text-muted">{Math.round(document.languageConfidence * 100)}%</span> : null}
            </div>
          </Field>
          <Field label="Category">
            <Select value={classification} onChange={(event) => setClassification(event.target.value)} disabled={!canWrite}>
              <option value="">Unclassified</option>
              {CATEGORIES.map((category) => (
                <option key={category} value={category}>
                  {statusLabel(category)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {document.detectedLanguage === null && document.script === 'Ethiopic' ? (
          <p className="text-xs text-muted">
            The script is Ethiopic, but the language could not be determined confidently. Choose Amharic or Tigrinya to correct it.
          </p>
        ) : null}

        <div className="flex flex-wrap gap-2">
          {canWrite ? (
            <Button
              size="sm"
              variant="secondary"
              loading={reviewMutation.isPending}
              onClick={() => reviewMutation.mutate({ languageOverride: languageOverride || null, classification: classification || null })}
            >
              Save language & category
            </Button>
          ) : null}
          {canWrite && document.status !== 'ready' ? (
            <Button size="sm" variant="primary" loading={reviewMutation.isPending} onClick={() => reviewMutation.mutate({ markReviewed: true })}>
              Mark reviewed
            </Button>
          ) : null}
          {document.reviewedAt ? <Badge tone="success">Reviewed {timeAgo(document.reviewedAt)}</Badge> : null}
        </div>

        {isImage ? (
          <div className="overflow-hidden rounded-lg border border-line bg-elevated/40">
            <img src={`/api/documents/${document.id}/download`} alt={document.name} className="max-h-80 w-full object-contain" />
          </div>
        ) : null}

        {detail.summary ? (
          <div className="rounded-lg border border-line bg-elevated/40 px-4 py-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Summary</p>
            <p className="mt-1 text-[13px] leading-relaxed text-fg">{detail.summary}</p>
          </div>
        ) : null}

        <Tabs
          tabs={[
            { id: 'text', label: 'Extracted text', badge: detail.pages.length || undefined },
            { id: 'fields', label: 'Fields', badge: detail.fields.length || undefined },
            { id: 'tables', label: 'Tables', badge: detail.tables.length || undefined },
            { id: 'codes', label: 'QR & barcodes', badge: detail.codes.length || undefined },
            { id: 'events', label: 'Activity', badge: detail.events.length || undefined },
          ]}
          value={tab}
          onChange={(next) => setTab(next as typeof tab)}
        />

        {tab === 'text' ? (
          detail.pages.length ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {detail.pages.map((item) => (
                  <button
                    key={item.pageNumber}
                    onClick={() => setPage(item.pageNumber)}
                    className={cn(
                      'rounded-md border px-2.5 py-1 text-[12px] font-medium transition-colors',
                      page === item.pageNumber ? 'border-primary/40 bg-primary/10 text-primary' : 'border-line text-muted hover:text-fg',
                    )}
                  >
                    Page {item.pageNumber}
                  </button>
                ))}
                {currentPage ? (
                  <span className="ml-auto text-[11px] text-muted">
                    {currentPage.ocrUsed ? 'OCR text' : 'Embedded text'}
                    {currentPage.ocrConfidence !== null ? ` · ${Math.round(currentPage.ocrConfidence * 100)}% confidence` : ''}
                  </span>
                ) : null}
              </div>
              <Textarea
                value={pageDraft}
                onChange={(event) => setPageDraft(event.target.value)}
                rows={14}
                disabled={!canWrite}
                dir="auto"
                className="font-mono text-[12px]"
              />
              {canWrite && currentPage ? (
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={reviewMutation.isPending}
                    disabled={pageDraft === currentPage.text}
                    onClick={() => reviewMutation.mutate({ pageTexts: [{ pageNumber: currentPage.pageNumber, text: pageDraft }] })}
                  >
                    Save page text
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <EmptyState icon={<ScanText className="h-5 w-5" />} title="No extracted text" description="This document has not produced any text yet." />
          )
        ) : null}

        {tab === 'fields' ? (
          detail.fields.length ? (
            <div className="space-y-2">
              {detail.fields.map((field) => (
                <div key={field.name} className="grid gap-2 rounded-lg border border-line px-3 py-2 sm:grid-cols-[160px_1fr_auto] sm:items-center">
                  <div>
                    <p className="text-[12px] font-medium text-fg">{statusLabel(field.name)}</p>
                    <p className="text-[10px] uppercase tracking-wide text-muted">
                      {field.method}
                      {field.pageNumber ? ` · p${field.pageNumber}` : ''}
                    </p>
                  </div>
                  <Input
                    value={fieldDraft[field.name] ?? ''}
                    placeholder={field.reviewStatus === 'missing' ? 'Not found in document' : ''}
                    onChange={(event) => setFieldDraft((current) => ({ ...current, [field.name]: event.target.value }))}
                    disabled={!canWrite}
                    dir="auto"
                  />
                  <Badge tone={field.value ? (field.reviewStatus === 'corrected' ? 'accent' : 'neutral') : 'warning'}>
                    {field.value ? field.reviewStatus : 'missing'}
                  </Badge>
                </div>
              ))}
              {canWrite ? (
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={reviewMutation.isPending}
                    onClick={() =>
                      reviewMutation.mutate({
                        fields: detail.fields.map((field) => ({
                          name: field.name,
                          value: (fieldDraft[field.name] ?? '').trim() || null,
                          reviewStatus: (fieldDraft[field.name] ?? '').trim() ? 'corrected' : 'missing',
                        })),
                      })
                    }
                  >
                    Save corrected fields
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <EmptyState icon={<FileText className="h-5 w-5" />} title="No structured fields" description="Enable automatic extraction in document settings, then reprocess." />
          )
        ) : null}

        {tab === 'tables' ? (
          detail.tables.length ? (
            <div className="space-y-4">
              {detail.tables.map((table, index) => (
                <div key={`${table.pageNumber}-${index}`} className="overflow-hidden rounded-lg border border-line">
                  <div className="flex items-center gap-2 border-b border-line bg-elevated/50 px-3 py-1.5 text-[11px] text-muted">
                    <Table2 className="h-3.5 w-3.5" /> Table {index + 1} · page {table.pageNumber} · {table.method === 'native' ? 'native document structure' : table.method}
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-[12px]">
                      <thead>
                        <tr>
                          {table.headers.map((header, headerIndex) => (
                            <th key={headerIndex} className="border-b border-line px-3 py-1.5 font-semibold text-muted">
                              {header || '—'}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {table.rows.slice(0, 60).map((row, rowIndex) => (
                          <tr key={rowIndex}>
                            {row.map((cell, cellIndex) => (
                              <td key={cellIndex} className="border-b border-line/60 px-3 py-1.5 text-fg" dir="auto">
                                {cell || '—'}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState icon={<Table2 className="h-5 w-5" />} title="No tables detected" description="Tables come from DOCX table structure or from delimiter-aligned rows in the extracted text." />
          )
        ) : null}

        {tab === 'codes' ? (
          detail.codes.length ? (
            <div className="space-y-2">
              {detail.codes.map((code, index) => (
                <div key={`${code.format}-${index}`} className="rounded-lg border border-line px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="accent">{code.format.replace(/_/g, ' ')}</Badge>
                    <span className="text-[11px] text-muted">Page {code.pageNumber}</span>
                    <span className="text-[11px] uppercase tracking-wide text-muted">{code.kind}</span>
                  </div>
                  <p className="mt-1 break-all font-mono text-[12px] text-fg" dir="auto">{code.text}</p>
                  {code.kind === 'url' ? (
                    <p className="mt-1 text-[11px] text-warning">
                      This is a link from the code. It was not opened. Check the destination before you use it.
                    </p>
                  ) : null}
                </div>
              ))}
              {detail.codeWarnings.length ? (
                <p className="text-[11px] text-muted">{detail.codeWarnings.join(' · ')}</p>
              ) : null}
            </div>
          ) : (
            <EmptyState icon={<ScanText className="h-5 w-5" />} title="No QR code or barcode found" description="Codes are decoded locally from the original image or PDF pages. A failed decode is reported here, never invented." />
          )
        ) : null}

        {tab === 'events' ? (
          <div className="space-y-2">
            {detail.events.map((event, index) => (
              <div key={index} className="flex items-start gap-2 rounded-lg border border-line px-3 py-2">
                <span
                  className={cn(
                    'mt-1 h-1.5 w-1.5 shrink-0 rounded-full',
                    event.level === 'error' ? 'bg-danger' : event.level === 'warn' ? 'bg-warning' : 'bg-primary',
                  )}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-[12px] font-medium text-fg">{statusLabel(event.stage)}</p>
                  <p className="text-[12px] text-muted">{event.message}</p>
                </div>
                <span className="shrink-0 text-[10px] text-muted">{timeAgo(event.created_at)}</span>
              </div>
            ))}
          </div>
        ) : null}
      </CardBody>
    </Card>
  );
}

function UploadModal({
  open,
  onClose,
  file,
  setFile,
  language,
  setLanguage,
  fileRef,
  loading,
  onUpload,
}: {
  open: boolean;
  onClose: () => void;
  file: File | null;
  setFile: (file: File | null) => void;
  language: string;
  setLanguage: (language: string) => void;
  fileRef: React.MutableRefObject<HTMLInputElement | null>;
  loading: boolean;
  onUpload: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Upload a document"
      description="PDF, DOCX, XLSX, CSV, TXT, JPG, PNG, WEBP or TIFF. Digital documents use embedded text; scans and images use OCR."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={loading} disabled={!file} onClick={onUpload}>
            Upload & process
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          className="flex w-full flex-col items-center gap-2 rounded-xl border border-dashed border-line bg-elevated/40 px-6 py-8 text-center transition-colors hover:border-primary/40"
        >
          <Upload className="h-6 w-6 text-primary" />
          <span className="text-sm font-medium text-fg">{file ? file.name : 'Choose a file'}</span>
          <span className="text-xs text-muted">{file ? formatBytes(file.size) : 'Click to browse'}</span>
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".pdf,.docx,.doc,.xlsx,.xls,.csv,.tsv,.txt,.md,.json,.jpg,.jpeg,.png,.webp,.tif,.tiff"
          className="hidden"
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
        />
        <Field label="Document language" hint="Optional">
          <Select value={language} onChange={(event) => setLanguage(event.target.value)}>
            {LANGUAGES.map((item) => (
              <option key={item.code} value={item.code}>
                {item.label === 'Any language' ? 'Detect automatically' : item.label}
              </option>
            ))}
          </Select>
        </Field>
        <p className="text-xs leading-relaxed text-muted">
          The original file is stored privately. Extracted text is kept separate and is never shared outside this workspace.
        </p>
      </div>
    </Modal>
  );
}

function SettingsModal({
  open,
  onClose,
  capabilities,
  loading,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  capabilities?: Capabilities;
  loading: boolean;
  onSave: (patch: Partial<OcrSettings>) => void;
}) {
  const [draft, setDraft] = useState<OcrSettings | null>(null);
  const providersQuery = useQuery<{ providers: any[] }>({ queryKey: ['ai-providers'], queryFn: () => api('/providers'), enabled: open });

  useEffect(() => {
    if (capabilities?.settings) setDraft(capabilities.settings);
  }, [capabilities?.settings]);

  const update = <K extends keyof OcrSettings>(key: K, value: OcrSettings[K]) => {
    setDraft((current) => (current ? { ...current, [key]: value } : current));
  };

  if (!draft) return null;

  // A language is offered for OCR only when its model file is present. When the
  // capability list has not loaded yet, keep the static list (the server still
  // refuses a missing model at run time).
  const installed = new Set((capabilities?.languages ?? []).filter((language) => language.available).map((language) => language.code));
  const selectableLanguages = LANGUAGES.filter((language) => language.code && (!installed.size || installed.has(language.code)));

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title="Document processing settings"
      description="Controls for OCR providers, languages, automatic Telegram processing and review requirements."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={loading} onClick={() => onSave(draft)}>
            Save settings
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div className="flex items-center justify-between rounded-lg border border-line px-3 py-2.5">
          <div>
            <p className="text-[13px] font-medium text-fg">Document processing enabled</p>
            <p className="text-xs text-muted">When off, new uploads are rejected and paused jobs stop.</p>
          </div>
          <input type="checkbox" checked={draft.enabled} onChange={(event) => update('enabled', event.target.checked)} />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Primary OCR provider">
            <Select value={draft.primaryProvider} onChange={(event) => update('primaryProvider', event.target.value as OcrSettings['primaryProvider'])}>
              <option value="auto">Automatic (best available)</option>
              <option value="tesseract">Tesseract (self-hosted)</option>
              <option value="http">External OCR endpoint</option>
              <option value="ai_vision">AI vision model</option>
            </Select>
          </Field>
          <Field label="Fallback provider">
            <Select value={draft.fallbackProvider} onChange={(event) => update('fallbackProvider', event.target.value as OcrSettings['fallbackProvider'])}>
              <option value="none">No fallback</option>
              <option value="tesseract">Tesseract</option>
              <option value="http">External OCR endpoint</option>
              <option value="ai_vision">AI vision model</option>
            </Select>
          </Field>
        </div>

        <div className="space-y-2 rounded-lg border border-line px-3 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Provider capabilities</p>
          {(capabilities?.providers ?? []).map((provider) => (
            <div key={provider.id} className="flex flex-wrap items-center gap-2 text-[12px]">
              <Badge tone={provider.available ? 'success' : 'neutral'}>{provider.available ? 'Available' : 'Not configured'}</Badge>
              <span className="font-medium text-fg">{provider.label}</span>
              <span className="text-muted">{provider.external ? 'External' : 'Self-hosted'} · {provider.formats.join(', ')}</span>
              <span className="text-muted">· Languages: {provider.languages.length ? provider.languages.join(', ') : 'none declared'}</span>
            </div>
          ))}
          <p className="text-[11px] leading-relaxed text-muted">
            Amharic and Tigrinya OCR only work when the installed Tesseract model is present. This is checked on disk and never assumed.
          </p>
          <div className="mt-2 space-y-1 border-t border-line pt-2">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Tesseract models on this server</p>
            {(capabilities?.languages ?? []).map((language) => (
              <div key={language.code} className="flex flex-wrap items-center gap-2 text-[12px]">
                <Badge tone={language.available ? 'success' : 'neutral'}>{language.available ? 'Installed' : 'Not installed'}</Badge>
                <span className="font-medium text-fg">{language.label}</span>
                <span className="text-muted">
                  {language.code} · {language.script}
                  {language.installedBytes ? ` · ${Math.round(language.installedBytes / 1024)} KB` : ''}
                </span>
              </div>
            ))}
            {capabilities?.engine?.engine ? (
              <p className="text-[11px] text-muted">
                Engine: {capabilities.engine.engine.name}
                {capabilities.engine.engine.version ? ` ${capabilities.engine.engine.version}` : ''} ·{' '}
                {capabilities.engine.engine.available ? 'available' : 'not available'} · models in {capabilities.engine.tessdata.directory}
              </p>
            ) : null}
          </div>
        </div>

                  <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Default document language" hint="Used when detection is ambiguous">
            <Select value={draft.defaultLanguage ?? ''} onChange={(event) => update('defaultLanguage', (event.target.value || null) as OcrSettings['defaultLanguage'])}>
              <option value="">Detect automatically</option>
              {selectableLanguages.map((language) => (
                <option key={language.code} value={language.code}>
                  {language.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Maximum PDF pages" hint="Per document">
            <Input type="number" min={1} max={500} value={draft.maxPdfPages} onChange={(event) => update('maxPdfPages', Number(event.target.value))} />
          </Field>
          <Field label="Maximum file size" hint="MB">
            <Input type="number" min={1} max={100} value={draft.maxFileMb} onChange={(event) => update('maxFileMb', Number(event.target.value))} />
          </Field>
          <Field label="Supported languages" hint="Only installed Tesseract models are listed">
            <div className="flex flex-wrap gap-3 pt-2">
              {selectableLanguages.map((language) => (
                <label key={language.code} className="flex items-center gap-1.5 text-[12px] text-fg">
                  <input
                    type="checkbox"
                    checked={draft.languages.includes(language.code)}
                    onChange={(event) => {
                      const next = event.target.checked
                        ? [...draft.languages, language.code]
                        : draft.languages.filter((code) => code !== language.code);
                      update('languages', next);
                    }}
                  />
                  {language.label}
                </label>
              ))}
            </div>
          </Field>
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          {[
            ['automaticTelegram', 'Process Telegram documents automatically', 'Downloads and extracts documents received by a connected bot.'],
            ['autoClassify', 'Automatic classification', 'Categorise documents as invoices, receipts, contracts and so on.'],
            ['autoExtract', 'Automatic field extraction', 'Extract dates, totals, names and other common fields.'],
            ['requireReview', 'Require human review', 'Mark processed documents as needing review before they are treated as final.'],
          ].map(([key, label, description]) => (
            <label key={key} className="flex items-start gap-2 rounded-lg border border-line px-3 py-2.5">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={Boolean((draft as any)[key])}
                onChange={(event) => update(key as keyof OcrSettings, event.target.checked as any)}
              />
              <span>
                <span className="block text-[13px] font-medium text-fg">{label}</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-muted">{description}</span>
              </span>
            </label>
          ))}
        </div>

        <div className="space-y-3 rounded-lg border border-line px-3 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">AI vision and structured extraction (optional)</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Vision provider">
              <Select
                value={draft.visionProviderId ?? ''}
                onChange={(event) => update('visionProviderId', event.target.value || null)}
              >
                <option value="">Not configured (deterministic extraction only)</option>
                {(providersQuery.data?.providers ?? []).map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.name} ({provider.kind})
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Model" hint="Must support images for OCR">
              <Input value={draft.visionModel ?? ''} onChange={(event) => update('visionModel', event.target.value || null)} placeholder="e.g. gemini-2.0-flash" />
            </Field>
          </div>
          <Field label="Languages this model is trusted to transcribe" description="Only languages you have verified for this model should be enabled.">
            <div className="flex flex-wrap gap-3 pt-2">
              {LANGUAGES.filter((language) => language.code).map((language) => (
                <label key={language.code} className="flex items-center gap-1.5 text-[12px] text-fg">
                  <input
                    type="checkbox"
                    checked={draft.visionLanguages.includes(language.code)}
                    onChange={(event) => {
                      const next = event.target.checked
                        ? [...draft.visionLanguages, language.code]
                        : draft.visionLanguages.filter((code) => code !== language.code);
                      update('visionLanguages', next);
                    }}
                  />
                  {language.label}
                </label>
              ))}
            </div>
          </Field>
        </div>
      </div>
    </Modal>
  );
}
