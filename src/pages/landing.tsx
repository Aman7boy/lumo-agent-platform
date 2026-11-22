import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  Blocks,
  Bot,
  BrainCircuit,
  Check,
  ChevronDown,
  Database,
  Fingerprint,
  Gauge,
  KeyRound,
  Layers,
  Lock,
  MessagesSquare,
  Mic,
  Plug,
  Send,
  ShieldCheck,
  Sparkles,
  Workflow,
} from 'lucide-react';
import { api, formatNumber, formatMoney } from '../lib/api';
import { brandName } from '../lib/brand';
import { Badge, Button, cn } from '../components/ui';
import { Logo } from '../components/layout';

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
  features: Record<string, any>;
}

const FEATURES = [
  {
    icon: <Bot className="h-4 w-4" />,
    title: 'Agent builder',
    body: 'Identity, instructions, model, tools, memory and channels — configured once, versioned on every publish.',
  },
  {
    icon: <Sparkles className="h-4 w-4" />,
    title: 'Any AI provider',
    body: 'OpenAI, Anthropic, Gemini, Groq, DeepSeek, OpenRouter, Ollama or any OpenAI-compatible endpoint you host.',
  },
  {
    icon: <Blocks className="h-4 w-4" />,
    title: 'Real tool execution',
    body: 'Tool registry with JSON schemas, argument validation, retries, timeouts, audit logs and human approval.',
  },
  {
    icon: <Database className="h-4 w-4" />,
    title: 'Knowledge with pgvector',
    body: 'Upload PDF, DOCX, XLSX, CSV or URLs. Chunked, embedded and retrieved per agent with workspace isolation.',
  },
  {
    icon: <Workflow className="h-4 w-4" />,
    title: 'Automations',
    body: 'Schedules, webhooks and conditions that invoke agents, run tools, send notifications and log every run.',
  },
  {
    icon: <Mic className="h-4 w-4" />,
    title: 'Voice providers',
    body: 'ElevenLabs, OpenAI audio, Deepgram, Cartesia, Google or your own endpoint — tested before activation.',
  },
  {
    icon: <Plug className="h-4 w-4" />,
    title: 'Integrations',
    body: 'Telegram, Slack, Discord, Notion, Stripe, Shopify, WhatsApp and custom REST APIs with verified connections.',
  },
  {
    icon: <Gauge className="h-4 w-4" />,
    title: 'Usage that adds up',
    body: 'Token, tool, voice and storage metering from real records — with plan limits enforced by the API.',
  },
];

const PROVIDERS = ['OpenAI', 'Anthropic', 'Google Gemini', 'DeepSeek', 'Groq', 'OpenRouter', 'Ollama', 'Custom endpoint'];
const CHANNELS = ['Web chat', 'Shareable link', 'Website widget', 'Telegram bot', 'REST API', 'Webhooks'];

const STEPS = [
  { title: 'Connect your providers', body: 'Add your own API keys. They are encrypted with AES-256-GCM and never leave the server.' },
  { title: 'Build the agent', body: 'Pick a template or start from scratch. Model, instructions, tools, memory and knowledge in one flow.' },
  { title: 'Deploy anywhere', body: 'Share a link, embed a widget, connect a Telegram bot or call the REST API with a scoped key.' },
  { title: 'Watch it work', body: 'Conversations, tool calls and token usage are recorded — failures show the real provider error.' },
];

const FAQS = [
  {
    q: 'Do I have to use your AI provider?',
    a: 'No. Every workspace brings its own provider keys. You can register any OpenAI-compatible endpoint, Anthropic, Gemini or Ollama, mix several per workspace, and choose a different model per agent.',
  },
  {
    q: 'Where do my API keys live?',
    a: 'Provider and integration credentials are encrypted with AES-256-GCM using a server-side master key, stored in PostgreSQL, and only ever decrypted inside the backend request that needs them. The browser only sees a masked hint.',
  },
  {
    q: 'How is tenant isolation enforced?',
    a: 'PostgreSQL row level security. Tenant queries run inside a transaction that switches to an unprivileged database role and binds the workspace id, so a missing filter returns zero rows instead of another tenant’s data.',
  },
  {
    q: 'Can the agent run actions on its own?',
    a: 'Only tools you attach, and only with the permissions you grant. Tools marked as sensitive pause the conversation and wait for a human approval before anything is executed.',
  },
  {
    q: 'What happens when a provider is not configured?',
    a: 'The UI shows “Not configured” and the API returns the real provider error. There are no simulated replies, fake connected states or placeholder analytics in the product.',
  },
];

function HeroMock() {
  return (
    <div className="relative overflow-hidden rounded-xl border border-line bg-surface shadow-[0_30px_80px_-40px_rgba(17,17,17,0.35)]">
      <div className="flex items-center gap-2 border-b border-line bg-[#FFFFFF] px-4 py-2.5">
        <span className="h-2 w-2 rounded-full bg-primary/70" />
        <span className="text-[11px] font-medium tracking-wide text-muted">Agent builder</span>
        <span className="ml-auto rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
          ACTIVE
        </span>
      </div>
      <div className="grid gap-4 p-4 sm:grid-cols-[1.15fr_1fr]">
        <div className="space-y-3">
          <div>
            <p className="text-[10px] uppercase tracking-widest text-muted">Identity</p>
            <p className="mt-1 text-sm font-semibold text-fg">Northwind Support</p>
            <p className="text-[12px] text-muted">Customer support · answers from policy docs</p>
          </div>
          <div className="rounded-lg border border-line bg-[#FFFFFF] p-2.5">
            <p className="text-[10px] uppercase tracking-widest text-muted">Model</p>
            <p className="mt-1 font-mono text-[12px] text-fg">anthropic / claude-sonnet-4</p>
            <p className="mt-1 text-[11px] text-muted">temperature 0.4 · max 1024 tokens</p>
          </div>
          <div className="rounded-lg border border-line bg-[#FFFFFF] p-2.5">
            <p className="text-[10px] uppercase tracking-widest text-muted">Tools</p>
            <ul className="mt-1.5 space-y-1 text-[12px]">
              {['knowledge_search', 'memory_save', 'http_request → orders-api'].map((tool) => (
                <li key={tool} className="flex items-center gap-1.5 font-mono text-fg/90">
                  <Check className="h-3 w-3 text-primary" />
                  {tool}
                </li>
              ))}
            </ul>
          </div>
        </div>
        <div className="rounded-lg border border-line bg-[#FFFFFF] p-3">
          <div className="flex items-center gap-2 border-b border-line pb-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-md border border-primary/30 bg-primary/10 text-primary">
              <Bot className="h-3 w-3" />
            </span>
            <span className="text-[12px] font-medium">Test conversation</span>
            <span className="ml-auto flex items-center gap-1 text-[10px] text-primary">
              <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-primary" /> live
            </span>
          </div>
          <div className="mt-2.5 space-y-2 text-[12px] leading-relaxed">
            <div className="ml-auto max-w-[85%] rounded-lg rounded-br-sm bg-elevated px-2.5 py-1.5 text-fg">
              My order arrived damaged — can I get a refund?
            </div>
            <div className="max-w-[92%] space-y-1.5">
              <span className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-primary-soft">
                <Database className="h-2.5 w-2.5" /> knowledge_search
              </span>
              <p className="rounded-lg rounded-bl-sm border border-line bg-surface px-2.5 py-1.5 text-muted">
                Yes — our policy covers damaged deliveries within 30 days. I can start the refund once you confirm the order id.
              </p>
            </div>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-t border-line bg-[#FFFFFF] px-4 py-2">
        {CHANNELS.slice(0, 4).map((channel) => (
          <span key={channel} className="rounded border border-line px-1.5 py-0.5 text-[10px] text-muted">
            {channel}
          </span>
        ))}
        <span className="ml-auto font-mono text-[10px] text-muted">Sample agent · UI preview</span>
      </div>
    </div>
  );
}

function PlanCard({ plan, highlight }: { plan: Plan; highlight?: boolean }) {
  const limits = [
    plan.agentLimit === null ? 'Unlimited agents' : `${plan.agentLimit} agent${plan.agentLimit === 1 ? '' : 's'}`,
    plan.memberLimit === null ? 'Unlimited members' : `${plan.memberLimit} member${plan.memberLimit === 1 ? '' : 's'}`,
    plan.monthlyTokenLimit === null ? 'Unlimited tokens' : `${formatNumber(plan.monthlyTokenLimit)} tokens / month`,
    plan.monthlyToolLimit === null ? 'Unlimited tool executions' : `${formatNumber(plan.monthlyToolLimit)} tool executions`,
    plan.storageMb === null ? 'Unlimited storage' : `${formatNumber(plan.storageMb)} MB knowledge storage`,
  ];
  return (
    <div
      className={cn(
        'flex flex-col rounded-xl border p-5',
        highlight ? 'border-primary/50 bg-primary/[0.04]' : 'border-line bg-surface',
      )}
    >
      <div className="flex items-center justify-between">
        <h3 className="text-[15px] font-semibold text-fg">{plan.name}</h3>
        {highlight ? <Badge tone="accent">Most popular</Badge> : null}
      </div>
      <p className="mt-1 min-h-[36px] text-[12px] leading-relaxed text-muted">{plan.description}</p>
      <p className="mt-3 text-2xl font-semibold tracking-tight text-fg">
        {plan.priceCents === 0 ? 'Free' : formatMoney(plan.priceCents, plan.currency)}
        {plan.priceCents > 0 ? <span className="text-[12px] font-normal text-muted"> / {plan.interval}</span> : null}
      </p>
      <ul className="mt-4 flex-1 space-y-1.5">
        {limits.map((limit) => (
          <li key={limit} className="flex items-start gap-1.5 text-[12px] text-muted">
            <Check className="mt-0.5 h-3 w-3 shrink-0 text-primary" />
            {limit}
          </li>
        ))}
      </ul>
      <Link to="/register" className="mt-5">
        <Button variant={highlight ? 'primary' : 'outline'} className="w-full">
          {plan.priceCents === 0 ? 'Start free' : 'Get started'}
        </Button>
      </Link>
    </div>
  );
}

export default function LandingPage() {
  const { data: pricing } = useQuery<{ plans: Plan[] }>({
    queryKey: ['public-plans'],
    queryFn: () => api('/public/plans'),
    retry: false,
  });
  const { data: platform } = useQuery<{ name: string; signupEnabled: boolean }>({
    queryKey: ['public-platform'],
    queryFn: () => api('/public/platform'),
    retry: false,
  });
  const [openFaq, setOpenFaq] = useState<string | null>(FAQS[0]!.q);
  const [mobileNav, setMobileNav] = useState(false);

  const plans = (pricing?.plans ?? []).filter((plan) => plan.id !== 'enterprise');
  const productName = brandName(platform?.name);

  return (
    <div className="min-h-dvh bg-ink">
      <header className="sticky top-0 z-40 border-b border-line/80 bg-ink/85 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-6 px-5">
          <Logo />
          <nav className="hidden items-center gap-6 text-[13px] text-muted md:flex">
            <a href="#platform" className="transition-colors hover:text-fg">
              Platform
            </a>
            <a href="#how" className="transition-colors hover:text-fg">
              How it works
            </a>
            <a href="#integrations" className="transition-colors hover:text-fg">
              Integrations
            </a>
            <a href="#pricing" className="transition-colors hover:text-fg">
              Pricing
            </a>
            <a href="#faq" className="transition-colors hover:text-fg">
              FAQ
            </a>
          </nav>
          <div className="ml-auto hidden items-center gap-2 md:flex">
            <Link to="/login">
              <Button variant="ghost" size="sm">
                Sign in
              </Button>
            </Link>
            <Link to="/register">
              <Button variant="primary" size="sm">
                Start building
              </Button>
            </Link>
          </div>
          <button
            className="ml-auto text-muted md:hidden"
            onClick={() => setMobileNav((value) => !value)}
            aria-label="Toggle navigation"
          >
            <Layers className="h-5 w-5" />
          </button>
        </div>
        {mobileNav ? (
          <div className="border-t border-line bg-surface px-5 py-3 md:hidden">
            {['platform', 'how', 'integrations', 'pricing', 'faq'].map((anchor) => (
              <a
                key={anchor}
                href={`#${anchor}`}
                onClick={() => setMobileNav(false)}
                className="block py-2 text-sm capitalize text-muted"
              >
                {anchor}
              </a>
            ))}
            <div className="mt-2 flex gap-2">
              <Link to="/login" className="flex-1">
                <Button variant="outline" className="w-full" size="sm">
                  Sign in
                </Button>
              </Link>
              <Link to="/register" className="flex-1">
                <Button variant="primary" className="w-full" size="sm">
                  Start building
                </Button>
              </Link>
            </div>
          </div>
        ) : null}
      </header>

      {/* hero */}
      <section className="relative overflow-hidden">
        <div className="pointer-events-none absolute inset-0 grid-lines opacity-40" />
        <div
          className="pointer-events-none absolute left-1/2 top-0 h-[420px] w-[820px] -translate-x-1/2 rounded-full opacity-30 blur-[120px]"
          style={{ background: 'radial-gradient(circle, rgba(17,17,17,0.35), transparent 65%)' }}
        />
        <div className="relative mx-auto grid max-w-6xl gap-12 px-5 pb-20 pt-16 lg:grid-cols-[1.05fr_1fr] lg:items-center lg:pt-24">
          <div>
            <span className="inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/[0.07] px-3 py-1 text-[11px] font-medium tracking-wide text-primary">
              <span className="h-1.5 w-1.5 rounded-full bg-primary" />
              AI agent operating system
            </span>
            <h1 className="mt-5 text-balance text-[40px] font-semibold leading-[1.05] tracking-[-0.03em] text-fg sm:text-[56px]">
              One Platform. <span className="text-primary">Unlimited AI Agents.</span>
            </h1>
            <p className="mt-5 max-w-xl text-[15px] leading-relaxed text-muted">
              Build, connect, and deploy intelligent AI agents for your personal life and business. Choose your AI, voice,
              tools, and integrations. Everything works together in one platform.
            </p>
            <div className="mt-7 flex flex-wrap items-center gap-3">
              <Link to="/register">
                <Button variant="primary" size="lg" icon={<ArrowRight className="h-4 w-4" />}>
                  Start Building
                </Button>
              </Link>
              <a href="#platform">
                <Button variant="outline" size="lg">
                  Explore Platform
                </Button>
              </a>
            </div>
            <div className="mt-8 flex flex-wrap gap-x-5 gap-y-2 text-[12px] text-muted">
              {['Bring your own AI provider', 'Bring your own voice provider', 'Connect your own tools', 'Multiple agents per workspace'].map(
                (item) => (
                  <span key={item} className="inline-flex items-center gap-1.5">
                    <Check className="h-3 w-3 text-primary" />
                    {item}
                  </span>
                ),
              )}
            </div>
          </div>
          <HeroMock />
        </div>
      </section>

      {/* feature grid */}
      <section id="platform" className="border-t border-line bg-[#FAFAFA] py-20">
        <div className="mx-auto max-w-6xl px-5">
          <div className="max-w-2xl">
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">The platform</p>
            <h2 className="mt-2.5 text-3xl font-semibold tracking-tight text-fg">
              Everything an agent needs, in one workspace
            </h2>
            <p className="mt-3 text-[14px] leading-relaxed text-muted">
              Agents are more than a prompt. {productName} gives each one a provider, a voice, tools that actually run, knowledge it can search, memory it can keep, and channels it can live on.
            </p>
          </div>
          <div className="mt-10 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {FEATURES.map((feature) => (
              <div
                key={feature.title}
                className="group rounded-xl border border-line bg-surface p-4 transition-colors hover:border-primary/30"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-elevated text-primary transition-colors group-hover:border-primary/40">
                  {feature.icon}
                </span>
                <h3 className="mt-3 text-[14px] font-semibold text-fg">{feature.title}</h3>
                <p className="mt-1.5 text-[12px] leading-relaxed text-muted">{feature.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* bring your own */}
      <section className="border-t border-line py-20">
        <div className="mx-auto grid max-w-6xl gap-10 px-5 lg:grid-cols-2 lg:items-center">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">Bring your own</p>
            <h2 className="mt-2.5 text-3xl font-semibold tracking-tight text-fg">
              Your models. Your keys. Your infrastructure.
            </h2>
            <p className="mt-3 text-[14px] leading-relaxed text-muted">
              {productName} is not tied to a single AI vendor. Register any provider, test the connection, discover its models, then
              assign a different model to each agent. Custom OpenAI-compatible endpoints work the same way as the built-ins.
            </p>
            <div className="mt-6 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {PROVIDERS.map((provider) => (
                <div
                  key={provider}
                  className="rounded-lg border border-line bg-surface px-2.5 py-2 text-center text-[11px] font-medium text-muted"
                >
                  {provider}
                </div>
              ))}
            </div>
            <div className="mt-6 flex flex-wrap gap-4 text-[12px] text-muted">
              <span className="inline-flex items-center gap-1.5">
                <Lock className="h-3.5 w-3.5 text-primary" /> AES-256-GCM credential encryption
              </span>
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5 text-primary" /> SSRF-guarded outbound calls
              </span>
            </div>
          </div>
          <div className="rounded-xl border border-line bg-surface p-5">
            <div className="flex items-center justify-between border-b border-line pb-3">
              <span className="text-[13px] font-semibold text-fg">Provider configuration</span>
              <Badge tone="success">
                <Check className="h-3 w-3" /> Verified
              </Badge>
            </div>
            <dl className="mt-4 space-y-3 text-[13px]">
              {[
                ['Provider name', 'Internal gateway'],
                ['Compatibility', 'OpenAI-compatible'],
                ['Base URL', 'https://llm.internal.example/v1'],
                ['API key', '••••••••7f2a'],
                ['Timeout', '60 000 ms'],
                ['Capabilities', 'chat · tools · embeddings'],
              ].map(([label, value]) => (
                <div key={label} className="flex items-baseline justify-between gap-4">
                  <dt className="text-muted">{label}</dt>
                  <dd className="truncate font-mono text-[12px] text-fg/90">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-4 rounded-lg border border-line bg-[#FFFFFF] px-3 py-2 text-[11px] leading-relaxed text-muted">
              Test connection and model discovery run server-side. Keys are never returned to the browser — only the masked
              hint shown above.
            </p>
          </div>
        </div>
      </section>

      {/* how it works */}
      <section id="how" className="border-t border-line bg-[#FAFAFA] py-20">
        <div className="mx-auto max-w-6xl px-5">
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">How it works</p>
          <h2 className="mt-2.5 text-3xl font-semibold tracking-tight text-fg">From zero to a deployed agent</h2>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {STEPS.map((step, index) => (
              <div key={step.title} className="relative rounded-xl border border-line bg-surface p-5">
                <span className="font-mono text-[11px] text-primary">0{index + 1}</span>
                <h3 className="mt-2 text-[14px] font-semibold text-fg">{step.title}</h3>
                <p className="mt-1.5 text-[12px] leading-relaxed text-muted">{step.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* integrations */}
      <section id="integrations" className="border-t border-line py-20">
        <div className="mx-auto max-w-6xl px-5">
          <div className="grid gap-10 lg:grid-cols-[1fr_1.1fr] lg:items-start">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">Integrations</p>
              <h2 className="mt-2.5 text-3xl font-semibold tracking-tight text-fg">
                Connect the tools you already run on
              </h2>
              <p className="mt-3 text-[14px] leading-relaxed text-muted">
                Each integration is verified with a real request before it is marked connected. Execution runs server-side
                behind SSRF protection, with logs and error surfaces you can actually read.
              </p>
              <div className="mt-5 space-y-2.5 text-[12px]">
                {[
                  ['Communication', 'Telegram · Slack · Discord · WhatsApp Business'],
                  ['Productivity', 'Notion · Google Workspace · Microsoft 365'],
                  ['Business', 'Stripe · Shopify · CRM & ERP via custom REST'],
                  ['Developer', 'Custom REST APIs · outbound webhooks · JSON tools'],
                ].map(([category, list]) => (
                  <div key={category} className="flex gap-3 rounded-lg border border-line bg-surface px-3 py-2">
                    <span className="w-28 shrink-0 text-[11px] uppercase tracking-wide text-muted">{category}</span>
                    <span className="text-fg/90">{list}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {[
                { icon: <MessagesSquare className="h-4 w-4" />, title: 'Conversations', body: 'Every channel lands in one inbox with tool-call traces.' },
                { icon: <KeyRound className="h-4 w-4" />, title: 'Scoped API keys', body: 'Hashed keys with per-key scopes and revocation.' },
                { icon: <Fingerprint className="h-4 w-4" />, title: 'Roles & permissions', body: 'Owner, admin, agent manager, member, viewer — enforced server-side.' },
                { icon: <BrainCircuit className="h-4 w-4" />, title: 'Memory', body: 'Conversation, long-term user and organisation memory, kept apart from knowledge.' },
                { icon: <Send className="h-4 w-4" />, title: 'Webhooks', body: 'Trigger an agent or workflow with a signed POST.' },
                { icon: <Database className="h-4 w-4" />, title: 'Knowledge', body: 'pgvector search scoped to the agent’s attached sources.' },
              ].map((item) => (
                <div key={item.title} className="rounded-xl border border-line bg-surface p-4">
                  <span className="flex h-7 w-7 items-center justify-center rounded-md border border-line bg-elevated text-primary">
                    {item.icon}
                  </span>
                  <h3 className="mt-2.5 text-[13px] font-semibold text-fg">{item.title}</h3>
                  <p className="mt-1 text-[12px] leading-relaxed text-muted">{item.body}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* security */}
      <section className="border-t border-line bg-[#FAFAFA] py-16">
        <div className="mx-auto grid max-w-6xl gap-6 px-5 sm:grid-cols-3">
          {[
            { icon: <Database className="h-4 w-4" />, title: 'Row level security', body: 'PostgreSQL RLS policies bind every tenant query to one workspace id.' },
            { icon: <ShieldCheck className="h-4 w-4" />, title: 'Human approval', body: 'Sensitive tools pause until a workspace member approves the action.' },
            { icon: <Lock className="h-4 w-4" />, title: 'Audit trail', body: 'Invitations, role changes, provider edits and tool runs are recorded.' },
          ].map((item) => (
            <div key={item.title} className="flex gap-3">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-primary/[0.07] text-primary">
                {item.icon}
              </span>
              <div>
                <h3 className="text-[13px] font-semibold text-fg">{item.title}</h3>
                <p className="mt-1 text-[12px] leading-relaxed text-muted">{item.body}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* pricing */}
      <section id="pricing" className="border-t border-line py-20">
        <div className="mx-auto max-w-6xl px-5">
          <div className="max-w-2xl">
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">Pricing</p>
            <h2 className="mt-2.5 text-3xl font-semibold tracking-tight text-fg">Plans that scale with your agents</h2>
            <p className="mt-3 text-[14px] leading-relaxed text-muted">
              Platform plans cover agents, members, storage and monthly usage. Your AI and voice provider bills stay with your
              own provider accounts — we never mark up your inference.
            </p>
          </div>
          {plans.length ? (
            <div className="mt-10 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {plans.map((plan) => (
                <PlanCard key={plan.id} plan={plan} highlight={plan.id === 'professional'} />
              ))}
            </div>
          ) : (
            <div className="mt-8 rounded-xl border border-line bg-surface p-6 text-[13px] text-muted">
              Pricing is temporarily unavailable. Sign in to see your workspace plan and limits.
            </div>
          )}
          <p className="mt-5 text-[12px] text-muted">
            Need custom limits, SSO or a dedicated deployment? The Enterprise plan is configured by your platform
            administrator.
          </p>
        </div>
      </section>

      {/* faq */}
      <section id="faq" className="border-t border-line bg-[#FAFAFA] py-20">
        <div className="mx-auto max-w-3xl px-5">
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">FAQ</p>
          <h2 className="mt-2.5 text-3xl font-semibold tracking-tight text-fg">Questions engineers ask</h2>
          <div className="mt-8 divide-y divide-line rounded-xl border border-line bg-surface">
            {FAQS.map((faq) => (
              <div key={faq.q}>
                <button
                  onClick={() => setOpenFaq(openFaq === faq.q ? null : faq.q)}
                  className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left"
                  aria-expanded={openFaq === faq.q}
                >
                  <span className="text-[14px] font-medium text-fg">{faq.q}</span>
                  <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted transition-transform', openFaq === faq.q && 'rotate-180')} />
                </button>
                {openFaq === faq.q ? (
                  <p className="px-5 pb-4 text-[13px] leading-relaxed text-muted">{faq.a}</p>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* CTA */}
      <section className="border-t border-line py-16">
        <div className="mx-auto flex max-w-4xl flex-col items-center rounded-xl border border-primary/25 bg-primary/[0.04] px-6 py-12 text-center">
          <h2 className="text-2xl font-semibold tracking-tight text-fg">Ship your first agent today</h2>
          <p className="mt-2 max-w-lg text-[13px] leading-relaxed text-muted">
            Create a workspace, connect a provider you already have a key for, and deploy a working agent in minutes.
          </p>
          <div className="mt-6 flex gap-3">
            <Link to={platform?.signupEnabled === false ? '/login' : '/register'}>
              <Button variant="primary" size="lg" icon={<ArrowRight className="h-4 w-4" />}>
                {platform?.signupEnabled === false ? 'Sign in' : 'Start Building'}
              </Button>
            </Link>
          </div>
        </div>
      </section>

      <footer className="border-t border-line py-10">
        <div className="mx-auto grid max-w-6xl gap-8 px-5 sm:grid-cols-[1.2fr_1fr_1fr_1fr]">
          <div>
            <Logo />
            <p className="mt-3 max-w-xs text-[12px] leading-relaxed text-muted">
              {productName} is a multi-tenant platform for building, connecting and deploying AI agents.
            </p>
          </div>
          {[
            { title: 'Product', links: [['Platform', '#platform'], ['Integrations', '#integrations'], ['Pricing', '#pricing']] },
            { title: 'Resources', links: [['How it works', '#how'], ['FAQ', '#faq'], ['API status', '/health']] },
            { title: 'Account', links: [['Sign in', '/login'], ['Create workspace', '/register']] },
          ].map((column) => (
            <div key={column.title}>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">{column.title}</p>
              <ul className="mt-3 space-y-1.5">
                {column.links.map(([label, href]) => (
                  <li key={label}>
                    <a href={href} className="text-[12px] text-muted transition-colors hover:text-fg">
                      {label}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className="mx-auto mt-8 flex max-w-6xl flex-wrap items-center justify-between gap-2 border-t border-line px-5 pt-5 text-[11px] text-muted">
          <span>© {new Date().getFullYear()} {productName}. All rights reserved.</span>
          <span className="font-mono">Build · Connect · Deploy</span>
        </div>
      </footer>
    </div>
  );
}
