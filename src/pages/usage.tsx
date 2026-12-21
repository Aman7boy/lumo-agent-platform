import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BarChart3, Sparkles, Wrench, Mic } from 'lucide-react';
import { api, formatMoney, formatNumber } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Card,
  CardBody,
  CardHeader,
  ErrorState,
  LoadingBlock,
  PageHeader,
  ProgressBar,
  StatCard,
  Table,
  Tabs,
  Td,
  Th,
} from '../components/ui';

interface Analytics {
  plan: {
    name: string;
    currency: string;
    monthlyTokenLimit: number | null;
    monthlyToolLimit: number | null;
    monthlyVoiceChars: number | null;
  };
  usage: { tokensIn: number; tokensOut: number; tokensTotal: number; toolExecutions: number; voiceChars: number; costUsd: number; storageBytes: number };
  series: { day: string; tokens_in: number; tokens_out: number; tool_executions: number; voice_chars: number }[];
  byAgent: { id: string; name: string; avatar_color: string; tokens: number; tools: number; voice_chars: number }[];
  byModel: { model: string; tokens: number }[];
}

const RANGE_TABS = [
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
  { id: '90', label: '90 days' },
] as const;

const tooltipStyle = {
  background: 'var(--color-surface)',
  border: '1px solid var(--color-line)',
  borderRadius: 8,
  fontSize: 12,
  color: 'var(--color-fg)',
  boxShadow: 'var(--shadow-pop)',
};

export default function UsagePage() {
  const { can } = useAuth();
  const [range, setRange] = useState<'7' | '30' | '90'>('30');

  const { data, isLoading, error, refetch } = useQuery<Analytics>({
    queryKey: ['usage', range],
    queryFn: () => api(`/dashboard/usage?days=${range}`),
    enabled: can('usage.read'),
  });

  if (!can('usage.read')) {
    return (
      <Card>
        <CardBody>
          <p className="text-[13px] text-muted">Your role does not include access to workspace usage.</p>
        </CardBody>
      </Card>
    );
  }
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;

  const series = (data?.series ?? []).map((point) => ({
    day: new Date(point.day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    tokensIn: Number(point.tokens_in),
    tokensOut: Number(point.tokens_out),
    tools: Number(point.tool_executions),
    voice: Number(point.voice_chars),
  }));

  return (
    <div className="space-y-5">
      <PageHeader
        title="Usage & analytics"
        description="Token, tool and voice consumption recorded from real provider calls and executions."
        actions={<Tabs value={range} onChange={setRange} tabs={RANGE_TABS.map((tab) => ({ ...tab, id: tab.id }))} />}
      />

      {isLoading || !data ? (
        <Card>
          <CardBody>
            <LoadingBlock lines={6} />
          </CardBody>
        </Card>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard
              label="Tokens this month"
              value={formatNumber(data.usage.tokensTotal)}
              hint={`${formatNumber(data.usage.tokensIn)} in · ${formatNumber(data.usage.tokensOut)} out`}
              icon={<Sparkles className="h-4 w-4" />}
            />
            <StatCard
              label="Tool executions"
              value={formatNumber(data.usage.toolExecutions)}
              hint={data.plan.monthlyToolLimit === null ? 'No limit' : `of ${formatNumber(data.plan.monthlyToolLimit)}`}
              icon={<Wrench className="h-4 w-4" />}
            />
            <StatCard
              label="Voice characters"
              value={formatNumber(data.usage.voiceChars)}
              hint={data.plan.monthlyVoiceChars === null ? 'No limit' : `of ${formatNumber(data.plan.monthlyVoiceChars)}`}
              icon={<Mic className="h-4 w-4" />}
            />
            <StatCard
              label="Provider cost"
              value={formatMoney(Math.round((data.usage.costUsd ?? 0) * 100), data.plan.currency)}
              hint="Recorded per request"
              icon={<BarChart3 className="h-4 w-4" />}
            />
          </div>

          <Card>
            <CardHeader
              title="Token consumption"
              description={`Daily input and output tokens over the last ${range} days.`}
              action={<Badge tone="neutral">{data.plan.name} plan</Badge>}
            />
            <CardBody>
              <div className="h-[260px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={series} margin={{ top: 4, right: 8, bottom: 0, left: -12 }}>
                    <defs>
                      <linearGradient id="tokensIn" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="var(--color-primary)" stopOpacity={0.22} />
                        <stop offset="100%" stopColor="var(--color-primary)" stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="tokensOut" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#9CA3AF" stopOpacity={0.28} />
                        <stop offset="100%" stopColor="#9CA3AF" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 4" stroke="var(--color-line)" vertical={false} />
                    <XAxis dataKey="day" tick={{ fontSize: 10, fill: 'var(--color-muted)' }} axisLine={false} tickLine={false} minTickGap={24} />
                    <YAxis tick={{ fontSize: 10, fill: 'var(--color-muted)' }} axisLine={false} tickLine={false} width={48} />
                    <Tooltip contentStyle={tooltipStyle} />
                    <Area type="monotone" dataKey="tokensIn" name="Input" stroke="var(--color-primary)" strokeWidth={1.6} fill="url(#tokensIn)" />
                    <Area type="monotone" dataKey="tokensOut" name="Output" stroke="#9CA3AF" strokeWidth={1.6} fill="url(#tokensOut)" />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </CardBody>
          </Card>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader title="Tool executions" description="Daily server-side tool calls." />
              <CardBody>
                <div className="h-[220px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={series} margin={{ top: 4, right: 8, bottom: 0, left: -16 }}>
                      <CartesianGrid strokeDasharray="3 4" stroke="var(--color-line)" vertical={false} />
                      <XAxis dataKey="day" tick={{ fontSize: 10, fill: 'var(--color-muted)' }} axisLine={false} tickLine={false} minTickGap={24} />
                      <YAxis tick={{ fontSize: 10, fill: 'var(--color-muted)' }} axisLine={false} tickLine={false} width={40} />
                      <Tooltip contentStyle={tooltipStyle} />
                      <Bar dataKey="tools" name="Executions" fill="var(--color-primary)" radius={[3, 3, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader title="Tokens by model" description="Output tokens this billing period." />
              <CardBody>
                {(data.byModel ?? []).length === 0 ? (
                  <p className="py-10 text-center text-[12px] text-muted">No model usage recorded this month.</p>
                ) : (
                  <div className="h-[220px] w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={data.byModel.map((row) => ({ model: row.model, tokens: Number(row.tokens) }))} layout="vertical" margin={{ left: 8, right: 12 }}>
                        <CartesianGrid strokeDasharray="3 4" stroke="var(--color-line)" horizontal={false} />
                        <XAxis type="number" tick={{ fontSize: 10, fill: 'var(--color-muted)' }} axisLine={false} tickLine={false} />
                        <YAxis type="category" dataKey="model" width={130} tick={{ fontSize: 10, fill: 'var(--color-fg)' }} axisLine={false} tickLine={false} />
                        <Tooltip contentStyle={tooltipStyle} />
                        <Bar dataKey="tokens" name="Tokens" fill="var(--color-primary-soft)" radius={[0, 3, 3, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </CardBody>
            </Card>
          </div>

          <Card>
            <CardHeader title="Usage by agent" description="This billing period." />
            <CardBody className="p-0">
              {(data.byAgent ?? []).length === 0 ? (
                <p className="px-5 py-8 text-center text-[12px] text-muted">No agents have used tokens yet.</p>
              ) : (
                <Table>
                  <thead>
                    <tr>
                      <Th>Agent</Th>
                      <Th>Tokens</Th>
                      <Th>Tool calls</Th>
                      <Th>Voice chars</Th>
                      <Th>Share</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byAgent.map((agent) => {
                      const max = Math.max(...data.byAgent.map((row) => Number(row.tokens)), 1);
                      return (
                        <tr key={agent.id}>
                          <Td>
                            <div className="flex items-center gap-2">
                              <span
                                className="flex h-6 w-6 items-center justify-center rounded border text-[9px] font-semibold"
                                style={{
                                  borderColor: `${agent.avatar_color}55`,
                                  background: `${agent.avatar_color}18`,
                                  color: agent.avatar_color,
                                }}
                              >
                                {agent.name.slice(0, 2).toUpperCase()}
                              </span>
                              <span className="truncate font-medium text-fg">{agent.name}</span>
                            </div>
                          </Td>
                          <Td className="font-mono">{formatNumber(Number(agent.tokens))}</Td>
                          <Td className="font-mono text-muted">{formatNumber(Number(agent.tools))}</Td>
                          <Td className="font-mono text-muted">{formatNumber(Number(agent.voice_chars))}</Td>
                          <Td className="w-[160px]">
                            <ProgressBar value={Number(agent.tokens)} max={max} />
                          </Td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              )}
            </CardBody>
          </Card>
        </>
      )}
    </div>
  );
}
