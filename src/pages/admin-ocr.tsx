import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Cpu, FileSearch, Gauge, Languages, RefreshCw, ScanText } from 'lucide-react';
import { api, formatBytes, formatDateTime, formatNumber } from '../lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  ErrorState,
  LoadingBlock,
  PageHeader,
  StatCard,
  Table,
  Td,
  Th,
} from '../components/ui';
import { AdminTabs } from '../components/layout';

interface LanguageModel {
  code: string;
  label: string;
  script: string;
  tesseractModel: boolean;
  modelFile: string | null;
  filePresent: boolean;
  fileBytes: number | null;
  sha256: string | null;
  availableForOcr: boolean;
  note: string;
}

interface OcrStatus {
  engine: {
    engine: { name: string; implementation: string; version: string | null; available: boolean; external: boolean; note: string };
    tessdata: { directory: string; exists: boolean; fileCount: number };
    models: LanguageModel[];
    ocrLanguages: string[];
    detectionOnly: string[];
    pdfRenderer: boolean;
    limits: { timeoutMs: number; pdfRenderScale: number };
    checkedAt: string;
  };
  worker: {
    mode: string;
    concurrency: number;
    active: number;
    activeDocuments: { orgId: string; documentId: string }[];
    engineAvailable: boolean;
    ocrLanguages: string[];
    pdfRenderer: boolean;
    timeoutMs: number;
  };
  queue: { type: string; status: string; count: number }[];
  documents: { total: number; ready: number; processing: number; reviewRequired: number; failed: number; pages: number; telegram: number };
  performance: { averageProcessingMs: number | null; medianProcessingMs: number | null; sampleSize: number; last24hAverageMs: number | null };
  providers: { provider: string; documents: number; averageMs: number | null }[];
  languages: { language: string; documents: number }[];
  failures: { id: string; name: string; orgName: string; failureCode: string | null; error: string | null; createdAt: string }[];
  failureReasons: { code: string; count: number }[];
  checkedAt: string;
}

function ms(value: number | null): string {
  if (value === null) return '—';
  if (value < 1000) return `${value} ms`;
  return `${(value / 1000).toFixed(1)} s`;
}

export default function AdminOcrPage() {
  const status = useQuery<OcrStatus>({
    queryKey: ['admin', 'ocr'],
    queryFn: () => api('/admin/ocr'),
    refetchInterval: 30_000,
  });

  if (status.isLoading) {
    return (
      <div className="space-y-4">
        <PageHeader eyebrow="Platform administration" title="Document OCR engine" description="Reading the local Tesseract engine…" />
        <Card>
          <CardBody>
            <LoadingBlock lines={6} />
          </CardBody>
        </Card>
      </div>
    );
  }
  if (status.error) return <ErrorState error={status.error} onRetry={() => void status.refetch()} />;

  const data = status.data!;
  const engine = data.engine;
  const installed = engine.models.filter((model) => model.availableForOcr);
  const missing = engine.models.filter((model) => !model.availableForOcr);

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Platform administration"
        title="Document OCR engine"
        description="Live state of the self-hosted Tesseract engine, its language models, the processing worker, failures and timing. Read from disk and from document records."
        actions={
          <Button size="sm" variant="secondary" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void status.refetch()}>
            Refresh
          </Button>
        }
      />

      <AdminTabs active="ocr" />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Engine"
          value={engine.engine.available ? 'Available' : 'Unavailable'}
          hint={`${engine.engine.name}${engine.engine.version ? ` ${engine.engine.version}` : ''} · ${engine.engine.implementation}`}
          icon={<Cpu className="h-4 w-4" />}
        />
        <StatCard
          label="Languages installed"
          value={String(installed.length)}
          hint={installed.length ? installed.map((model) => model.code).join(' · ') : 'No traineddata found'}
          icon={<Languages className="h-4 w-4" />}
        />
        <StatCard
          label="Average processing time"
          value={ms(data.performance.averageProcessingMs)}
          hint={`${data.performance.sampleSize} scans in 30 days · median ${ms(data.performance.medianProcessingMs)}`}
          icon={<Gauge className="h-4 w-4" />}
        />
        <StatCard
          label="Documents"
          value={formatNumber(data.documents.total)}
          hint={`${data.documents.ready} ready · ${data.documents.processing} in progress · ${data.documents.failed} failed`}
          icon={<FileSearch className="h-4 w-4" />}
        />
      </div>

      <Card>
        <CardHeader
          title="Language models"
          description="A language is available only when its traineddata file is present. Detection-only languages are never used for OCR."
          action={<Badge tone={installed.length ? 'success' : 'danger'}>{engine.tessdata.fileCount} model files</Badge>}
        />
        <CardBody className="p-0">
          {engine.models.length === 0 ? (
            <EmptyState title="No language models" description="Place eng, amh or tir traineddata in the tessdata directory." />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Language</Th>
                  <Th>Script</Th>
                  <Th>Model</Th>
                  <Th>Status</Th>
                  <Th>Size</Th>
                  <Th>SHA-256</Th>
                </tr>
              </thead>
              <tbody>
                {engine.models.map((model) => (
                  <tr key={model.code}>
                    <Td>
                      <span className="font-medium text-fg">{model.label}</span>
                      <span className="ml-1.5 text-[11px] text-muted">{model.code}</span>
                    </Td>
                    <Td className="text-muted">{model.script}</Td>
                    <Td className="text-muted">{model.modelFile ?? 'none published'}</Td>
                    <Td>
                      <Badge tone={model.availableForOcr ? 'success' : 'neutral'}>
                        {model.availableForOcr ? 'Installed and verified' : model.tesseractModel ? 'File missing' : 'No Tesseract model'}
                      </Badge>
                    </Td>
                    <Td className="text-muted">{model.fileBytes ? formatBytes(model.fileBytes) : '—'}</Td>
                    <Td className="font-mono text-[11px] text-muted">{model.sha256 ? `${model.sha256.slice(0, 16)}…` : '—'}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <div className="space-y-2 border-t border-line px-5 py-4">
            {missing.map((model) => (
              <p key={model.code} className="text-[12px] leading-relaxed text-muted">
                <span className="font-medium text-fg">{model.label}:</span> {model.note}
              </p>
            ))}
          </div>
        </CardBody>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="OCR worker" description="The engine runs inside this server process." />
          <CardBody className="space-y-2 text-[13px]">
            <div className="flex justify-between gap-3">
              <span className="text-muted">Worker mode</span>
              <span className="text-fg">{data.worker.mode} · concurrency {data.worker.concurrency}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="text-muted">Active scans</span>
              <span className="text-fg">{data.worker.active}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="text-muted">PDF page renderer</span>
              <span className="text-fg">{data.worker.pdfRenderer ? 'available (local)' : 'not available'}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="text-muted">Timeout per scan</span>
              <span className="text-fg">{Math.round(data.worker.timeoutMs / 1000)} s</span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="text-muted">Tessdata directory</span>
              <span className="max-w-[60%] truncate font-mono text-[11px] text-fg" title={engine.tessdata.directory}>
                {engine.tessdata.directory}
              </span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="text-muted">Checked</span>
              <span className="text-fg">{formatDateTime(engine.checkedAt)}</span>
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Projected capacity" description="Queue and page counts from the job table." />
          <CardBody className="space-y-2 text-[13px]">
            {data.queue.length === 0 ? (
              <p className="text-muted">No OCR jobs have run yet.</p>
            ) : (
              data.queue.map((row) => (
                <div key={`${row.type}:${row.status}`} className="flex justify-between gap-3">
                  <span className="text-muted">{row.type} · {row.status}</span>
                  <span className="text-fg">{formatNumber(row.count)}</span>
                </div>
              ))
            )}
            <div className="mt-2 border-t border-line pt-2 text-[12px] text-muted">
              {formatNumber(data.documents.pages)} pages stored · {formatNumber(data.documents.telegram)} from Telegram ·{' '}
              {data.documents.reviewRequired} need review
            </div>
            {data.providers.length ? (
              <div className="space-y-1 border-t border-line pt-2">
                {data.providers.map((row) => (
                  <div key={row.provider} className="flex justify-between gap-3">
                    <span className="text-muted">{row.provider}</span>
                    <span className="text-fg">{formatNumber(row.documents)} docs · {ms(row.averageMs)}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Processing failures"
          description="Last 20 failed documents across all workspaces, with the recorded failure code."
          action={<Badge tone={data.failures.length ? 'warning' : 'neutral'}>{data.failures.length}</Badge>}
        />
        <CardBody className="p-0">
          {data.failures.length === 0 ? (
            <div className="px-5 py-8 text-center text-[12px] text-muted">No failed documents are recorded.</div>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Document</Th>
                  <Th>Workspace</Th>
                  <Th>Code</Th>
                  <Th>Reason</Th>
                  <Th>When</Th>
                </tr>
              </thead>
              <tbody>
                {data.failures.map((failure) => (
                  <tr key={failure.id}>
                    <Td className="max-w-[220px] truncate text-fg">{failure.name}</Td>
                    <Td className="text-muted">{failure.orgName}</Td>
                    <Td>
                      <Badge tone="danger">{failure.failureCode ?? 'unknown'}</Badge>
                    </Td>
                    <Td className="max-w-[360px] text-muted">{failure.error ?? '—'}</Td>
                    <Td className="text-muted">{formatDateTime(failure.createdAt)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {data.failureReasons.length ? (
            <div className="flex flex-wrap gap-2 border-t border-line px-5 py-3">
              {data.failureReasons.map((reason) => (
                <span key={reason.code} className="inline-flex items-center gap-1 text-[11px] text-muted">
                  <AlertTriangle className="h-3 w-3" /> {reason.code}: {reason.count}
                </span>
              ))}
            </div>
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Detected document languages" description="Language recorded on processed documents. This is detection, not a claim about installed models." />
        <CardBody>
          {data.languages.length === 0 ? (
            <p className="text-[12px] text-muted">No document language has been recorded yet.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {data.languages.map((row) => (
                <Badge key={row.language} tone="neutral">
                  <ScanText className="mr-1 h-3 w-3" />
                  {row.language}: {row.documents}
                </Badge>
              ))}
            </div>
          )}
          <p className="mt-3 text-[11px] leading-relaxed text-muted">
            Amharic and Tigrinya share the Ethiopic script, so language detection inside that script is a heuristic.
            Afaan Oromoo can be detected from its Latin-script words, but Tesseract has no Oromo model, so it is never offered as an OCR language.
          </p>
        </CardBody>
      </Card>
    </div>
  );
}
