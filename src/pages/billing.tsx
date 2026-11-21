import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, CreditCard, Info } from 'lucide-react';
import { api, formatMoney, formatNumber, formatDateTime } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  ConfirmDialog,
  ErrorState,
  LoadingBlock,
  PageHeader,
  ProgressBar,
  StatCard,
  cn,
  useToast,
} from '../components/ui';

interface Plan {
  id: string;
  name: string;
  description: string | null;
  priceCents: number;
  currency: string;
  interval: string;
  agentLimit: number | null;
  memberLimit: number | null;
  monthlyTokenLimit: number | null;
  monthlyToolLimit: number | null;
  monthlyVoiceChars: number | null;
  storageMb: number | null;
  features: Record<string, unknown> | null;
}

interface BillingOverview {
  plan: {
    id: string;
    name: string;
    priceCents: number;
    currency: string;
    agentLimit: number | null;
    memberLimit: number | null;
    monthlyTokenLimit: number | null;
    monthlyToolLimit: number | null;
    monthlyVoiceChars: number | null;
    storageMb: number | null;
  };
  usage: { tokensTotal: number; toolExecutions: number; voiceChars: number; storageBytes: number; costUsd: number };
  plans: Plan[];
  subscription: {
    status: string;
    provider: string;
    currentPeriodStart: string | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
  } | null;
  payment: { provider: string; configured: boolean };
  history: { id: string; action: string; metadata: Record<string, any> | null; created_at: string }[];
}

function limitLabel(limit: number | null, suffix = '') {
  return limit === null ? 'Unlimited' : `${formatNumber(limit)}${suffix}`;
}

export default function BillingPage() {
  const { can, me } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [pendingPlan, setPendingPlan] = useState<Plan | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);

  const { data, isLoading, error, refetch } = useQuery<BillingOverview>({
    queryKey: ['billing'],
    queryFn: () => api('/dashboard/billing'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['billing'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
    void queryClient.invalidateQueries({ queryKey: ['me'] });
  };

  const changeMutation = useMutation({
    mutationFn: (planId: string) => api('/dashboard/billing/change-plan', { method: 'POST', body: { planId } }),
    onSuccess: () => {
      setPendingPlan(null);
      invalidate();
      push({ tone: 'success', title: 'Plan updated' });
    },
    onError: (err) => {
      const message = (err as Error).message;
      push({
        tone: 'error',
        title: 'Plan change not completed',
        description: message,
      });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () => api('/dashboard/billing/cancel', { method: 'POST', body: {} }),
    onSuccess: () => {
      setCancelOpen(false);
      invalidate();
      push({ tone: 'info', title: 'Cancellation requested', description: 'The plan stays active until the end of the current period.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not request cancellation', description: (err as Error).message }),
  });

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (isLoading || !data) {
    return (
      <Card>
        <CardBody>
          <LoadingBlock lines={5} />
        </CardBody>
      </Card>
    );
  }

  const { plan, usage, plans, subscription, payment } = data;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Billing & plan"
        description={`Current plan for ${me?.currentOrg?.name ?? 'this workspace'}. Usage is metered from real executions.`}
        actions={
          can('billing.manage') && subscription && !subscription.cancelAtPeriodEnd ? (
            <Button variant="outline" onClick={() => setCancelOpen(true)}>
              Cancel plan
            </Button>
          ) : null
        }
      />

      {!payment.configured ? (
        <div className="flex items-start gap-2.5 rounded-lg border border-warning/30 bg-warning/[0.06] px-4 py-3">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="text-[12.5px] leading-relaxed text-fg">
            <p className="font-medium">Payments are not configured on this platform.</p>
            <p className="mt-0.5 text-muted">
              Paid plans cannot be purchased until a payment provider is set up in platform settings. Downgrades to the free plan
              always work. No charge is ever simulated.
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Plan" value={plan.name} hint={plan.priceCents ? `${formatMoney(plan.priceCents, plan.currency)}/mo` : 'Free'} icon={<CreditCard className="h-4 w-4" />} />
        <StatCard label="Tokens this month" value={formatNumber(usage.tokensTotal)} hint={limitLabel(plan.monthlyTokenLimit, ' limit')} />
        <StatCard label="Tool executions" value={formatNumber(usage.toolExecutions)} hint={limitLabel(plan.monthlyToolLimit, ' limit')} />
        <StatCard label="Estimated cost" value={formatMoney(Math.round((usage.costUsd ?? 0) * 100), plan.currency)} hint="From recorded provider usage" />
      </div>

      <Card>
        <CardHeader title="Included in your plan" description="Limits are enforced by the API when you create resources or run agents." />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          {[
            { label: 'Agents', value: `${plan.agentLimit === null ? 'Unlimited' : plan.agentLimit}` },
            { label: 'Members', value: `${plan.memberLimit === null ? 'Unlimited' : plan.memberLimit}` },
            { label: 'Tokens / month', value: limitLabel(plan.monthlyTokenLimit === null ? null : plan.monthlyTokenLimit) },
            { label: 'Tool calls / month', value: limitLabel(plan.monthlyToolLimit === null ? null : plan.monthlyToolLimit) },
            { label: 'Voice characters', value: limitLabel(plan.monthlyVoiceChars === null ? null : plan.monthlyVoiceChars) },
            { label: 'Storage', value: plan.storageMb === null ? 'Unlimited' : `${plan.storageMb} MB` },
          ].map((item) => (
            <div key={item.label} className="flex items-center justify-between border-b border-line/60 pb-2 text-[13px]">
              <span className="text-muted">{item.label}</span>
              <span className="font-medium text-fg">{item.value}</span>
            </div>
          ))}
          <div className="sm:col-span-2">
            <div className="flex items-center justify-between text-[12px]">
              <span className="text-muted">Token usage this month</span>
              <span className="font-mono text-fg">
                {formatNumber(usage.tokensTotal)} / {plan.monthlyTokenLimit === null ? '∞' : formatNumber(plan.monthlyTokenLimit)}
              </span>
            </div>
            <div className="mt-1.5">
              <ProgressBar value={usage.tokensTotal} max={plan.monthlyTokenLimit} />
            </div>
          </div>
        </CardBody>
      </Card>

      <div className="grid gap-3 md:grid-cols-3">
        {plans.map((option) => {
          const current = option.id === plan.id;
          const locked = option.priceCents > 0 && !payment.configured;
          return (
            <Card key={option.id} className={cn('flex flex-col', current && 'border-primary/40')}>
              <CardBody className="flex-1 space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-[14px] font-semibold text-fg">{option.name}</p>
                  {current ? <Badge tone="accent">current</Badge> : null}
                </div>
                <p className="text-2xl font-semibold tracking-tight text-fg">
                  {option.priceCents ? formatMoney(option.priceCents, option.currency) : 'Free'}
                  <span className="text-[12px] font-normal text-muted">{option.priceCents ? `/${option.interval}` : ''}</span>
                </p>
                {option.description ? <p className="text-[12px] leading-relaxed text-muted">{option.description}</p> : null}
                <ul className="space-y-1.5 text-[12px] text-muted">
                  <li className="flex items-center gap-1.5">
                    <Check className="h-3 w-3" /> {option.agentLimit === null ? 'Unlimited' : option.agentLimit} agents
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Check className="h-3 w-3" /> {option.memberLimit === null ? 'Unlimited' : option.memberLimit} members
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Check className="h-3 w-3" /> {option.monthlyTokenLimit === null ? 'Unlimited' : formatNumber(option.monthlyTokenLimit)} tokens
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Check className="h-3 w-3" /> {option.monthlyToolLimit === null ? 'Unlimited' : formatNumber(option.monthlyToolLimit)} tool calls
                  </li>
                </ul>
                {locked ? (
                  <p className="flex items-start gap-1.5 rounded-md border border-line bg-elevated/60 px-2 py-1.5 text-[11px] text-muted">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" /> Requires a payment provider — not configured
                  </p>
                ) : null}
              </CardBody>
              <div className="border-t border-line px-5 py-3">
                <Button
                  variant={current ? 'outline' : 'primary'}
                  size="sm"
                  disabled={current || !can('billing.manage') || locked}
                  onClick={() => setPendingPlan(option)}
                >
                  {current ? 'Current plan' : locked ? 'Unavailable' : option.priceCents ? 'Choose plan' : 'Downgrade to free'}
                </Button>
              </div>
            </Card>
          );
        })}
      </div>

      <Card>
        <CardHeader
          title="Billing history"
          description={
            subscription
              ? `Subscription ${subscription.status}${subscription.currentPeriodEnd ? ` · renews ${formatDateTime(subscription.currentPeriodEnd)}` : ''}`
              : 'No subscription records yet.'
          }
        />
        <CardBody className="p-0">
          {data.history.length === 0 ? (
            <p className="px-5 py-8 text-center text-[12px] text-muted">No billing events recorded.</p>
          ) : (
            <ul className="divide-y divide-line/60">
              {data.history.map((entry) => (
                <li key={entry.id} className="flex flex-wrap items-center gap-2 px-5 py-2.5">
                  <Badge tone="neutral" className="font-mono text-[10px]">
                    {entry.action}
                  </Badge>
                  <span className="text-[12px] text-muted">
                    {entry.metadata?.to ? `Changed to ${entry.metadata.to}` : entry.metadata?.planId ?? ''}
                  </span>
                  <span className="ml-auto font-mono text-[10.5px] text-muted/70">{formatDateTime(entry.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      <ConfirmDialog
        open={Boolean(pendingPlan)}
        onClose={() => setPendingPlan(null)}
        onConfirm={() => pendingPlan && changeMutation.mutate(pendingPlan.id)}
        loading={changeMutation.isPending}
        tone="primary"
        title={`Switch to ${pendingPlan?.name ?? 'this plan'}?`}
        description={
          pendingPlan?.priceCents
            ? 'This plan requires a payment. If no payment provider is configured the request will be rejected — nothing is charged.'
            : 'The workspace moves to the free plan limits immediately.'
        }
        confirmLabel="Confirm change"
      />

      <ConfirmDialog
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        onConfirm={() => cancelMutation.mutate()}
        loading={cancelMutation.isPending}
        title="Cancel this plan?"
        description="The workspace keeps current limits until the end of the billing period, then returns to the free plan."
        confirmLabel="Request cancellation"
      />
    </div>
  );
}
