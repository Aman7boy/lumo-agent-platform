import { useQuery } from '@tanstack/react-query';
import { Activity, Cpu, HardDrive, Wrench } from 'lucide-react';
import { api, formatBytes, formatNumber } from '../lib/api';
import {
  Badge,
  Card,
  CardBody,
  CardHeader,
  ErrorState,
  LoadingBlock,
  PageHeader,
  StatCard,
  Table,
  Td,
  Th,
  statusTone,
} from '../components/ui';

interface UsageResponse {
  totals: {
    tokens_in: number;
    tokens_out: number;
    storage_bytes: number;
    tool_executions: number;
    tool_errors: number;
    failed_jobs: number;
    queued_jobs: number;
    active_api_keys: number;
  };
  daily: { day: string; tokens: number; tool_executions: number }[];
  organizations: {
    id: string;
    name: string;
    status: string;
    tokens: number;
    tool_executions: number;
    agents: number;
  }[];
}

export default function AdminUsagePage() {
  const usage = useQuery<UsageResponse>({ queryKey: ['admin', 'usage'], queryFn: () => api('/admin/usage') });

  if (usage.isLoading) {
    return (
      <div className="space-y-4">
        <PageHeader title="Usage" description="Loading metered usage…" />
        <Card>
          <CardBody>
            <LoadingBlock lines={5} />
          </CardBody>
        </Card>
      </div>
    );
  }
  if (usage.error) return <ErrorState error={usage.error} onRetry={() => void usage.refetch()} />;

  const totals = usage.data!.totals;
  const maxTokens = Math.max(1, ...usage.data!.daily.map((row) => Number(row.tokens)));

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Platform administration"
        title="Usage and execution monitoring"
        description="Metered usage for the current month, read from usage records, tool executions and the job queue."
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Tokens this month"
          value={formatNumber(Number(totals.tokens_in) + Number(totals.tokens_out))}
          hint={`${formatNumber(Number(totals.tokens_in))} in · ${formatNumber(Number(totals.tokens_out))} out`}
          icon={<Cpu className="h-4 w-4" />}
        />
        <StatCard
          label="Tool executions"
          value={formatNumber(totals.tool_executions)}
          hint={`${totals.tool_errors} failed`}
          icon={<Wrench className="h-4 w-4" />}
        />
        <StatCard label="Stored data" value={formatBytes(Number(totals.storage_bytes))} hint="All workspaces" icon={<HardDrive className="h-4 w-4" />} />
        <StatCard
          label="Job queue"
          value={`${totals.queued_jobs} queued`}
          hint={`${totals.failed_jobs} failed · ${totals.active_api_keys} API keys used`}
          icon={<Activity className="h-4 w-4" />}
        />
      </div>

      <Card>
        <CardHeader title="Last 14 days" description="Token volume and tool executions per day." />
        <CardBody>
          <div className="flex h-40 items-end gap-1.5">
            {usage.data!.daily.map((row) => {
              const height = Math.max(2, Math.round((Number(row.tokens) / maxTokens) * 100));
              return (
                <div key={row.day} className="group flex flex-1 flex-col items-center justify-end gap-1">
                  <div
                    className="w-full rounded-t bg-primary/70 transition-colors group-hover:bg-primary"
                    style={{ height: `${height}%` }}
                    title={`${row.day}: ${formatNumber(Number(row.tokens))} tokens · ${row.tool_executions} tools`}
                  />
                  <span className="text-[9px] text-muted/70">{String(row.day).slice(5, 10)}</span>
                </div>
              );
            })}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Usage by workspace" description="Top workspaces this month." />
        <CardBody className="p-0">
          {usage.data!.organizations.length === 0 ? (
            <p className="px-5 py-8 text-center text-[12px] text-muted">No usage recorded this month.</p>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Workspace</Th>
                  <Th>Status</Th>
                  <Th>Agents</Th>
                  <Th>Tokens</Th>
                  <Th>Tool executions</Th>
                </tr>
              </thead>
              <tbody>
                {usage.data!.organizations.map((row) => (
                  <tr key={row.id}>
                    <Td className="text-[13px] text-fg">{row.name}</Td>
                    <Td>
                      <Badge tone={statusTone(row.status)}>{row.status}</Badge>
                    </Td>
                    <Td className="text-muted">{row.agents}</Td>
                    <Td className="text-muted">{formatNumber(Number(row.tokens))}</Td>
                    <Td className="text-muted">{formatNumber(row.tool_executions)}</Td>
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
