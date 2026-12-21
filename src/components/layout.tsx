import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  BarChart3,
  Bell,
  Blocks,
  Bot,
  Building2,
  ChevronDown,
  CreditCard,
  FileText as FileTextIcon,
  FolderOpen,
  Gauge,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  MessagesSquare,
  Mic,
  Plug,
  ScanText,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Users,
  Workflow,
  X,
} from 'lucide-react';
import { api, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import { BRAND, useBrandName } from '../lib/brand';
import { Avatar, Badge, Button, ThemeToggle, cn } from './ui';

interface NavItem {
  to: string;
  label: string;
  icon: ReactNode;
  end?: boolean;
  badge?: string;
}

const WORKSPACE_NAV: { title: string; items: NavItem[] }[] = [
  {
    title: 'Build',
    items: [
      { to: '/app', label: 'Overview', icon: <LayoutDashboard className="h-4 w-4" />, end: true },
      { to: '/app/agents', label: 'My agents', icon: <Bot className="h-4 w-4" /> },
      { to: '/app/conversations', label: 'Conversations', icon: <MessagesSquare className="h-4 w-4" /> },
      { to: '/app/knowledge', label: 'Knowledge base', icon: <FolderOpen className="h-4 w-4" /> },
      { to: '/app/documents', label: 'Documents & OCR', icon: <FileTextIcon className="h-4 w-4" /> },
    ],
  },
  {
    title: 'Connect',
    items: [
      { to: '/app/providers', label: 'AI providers', icon: <Sparkles className="h-4 w-4" /> },
      { to: '/app/voice', label: 'Voice', icon: <Mic className="h-4 w-4" /> },
      { to: '/app/configuration', label: 'Service configuration', icon: <Settings className="h-4 w-4" /> },
      { to: '/app/tools', label: 'Tools', icon: <Blocks className="h-4 w-4" /> },
      { to: '/app/integrations', label: 'Integration Center', icon: <Plug className="h-4 w-4" />, end: true },
      { to: '/app/integrations/google-workspace', label: 'Google Workspace', icon: <FileTextIcon className="h-4 w-4" /> },
      { to: '/app/integrations/telegram', label: 'Telegram', icon: <Send className="h-4 w-4" /> },
    ],
  },
  {
    title: 'Operate',
    items: [
      { to: '/app/automations', label: 'Automations', icon: <Workflow className="h-4 w-4" /> },
      { to: '/app/delivery', label: 'Agent delivery', icon: <Send className="h-4 w-4" /> },
      { to: '/app/deployments', label: 'Deployments & API', icon: <KeyRound className="h-4 w-4" /> },
      { to: '/app/applications', label: 'Client apps', icon: <Blocks className="h-4 w-4" /> },
      { to: '/app/usage', label: 'Usage & analytics', icon: <BarChart3 className="h-4 w-4" /> },
    ],
  },
  {
    title: 'Workspace',
    items: [
      { to: '/app/team', label: 'Team & members', icon: <Users className="h-4 w-4" /> },
      { to: '/app/billing', label: 'Billing & plan', icon: <CreditCard className="h-4 w-4" /> },
      { to: '/app/settings', label: 'Settings', icon: <Settings className="h-4 w-4" /> },
    ],
  },
];

export function Logo({ compact }: { compact?: boolean }) {
  const brandName = useBrandName();
  return (
    <Link to="/app" className="group flex items-center gap-2.5">
      <span className="relative flex h-8 w-8 items-center justify-center overflow-hidden rounded-[9px] bg-primary text-on-primary shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_2px_8px_-2px_rgba(10,10,10,0.5)] transition-transform duration-300 group-hover:scale-[1.04]">
        <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden>
          <path d="M4.5 7.2c1.9 1.5 2.5 3.6 2 5.3.2 1.4 1 2.4 2.3 2.2 1.3-.2 3.7-2.5 4.9-4.8M9.8 15.9c1.6 1.8 3.4 1.9 5.2.8" />
        </svg>
      </span>
      {!compact ? (
        <span className="text-[16px] font-semibold tracking-[-0.02em] text-current">
          {brandName}<span className="text-muted">.</span>
        </span>
      ) : null}
    </Link>
  );
}

function WorkspaceSwitcher() {
  const { me, switchWorkspace } = useAuth();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const current = me?.workspaces.find((workspace) => workspace.id === me.currentOrg?.id) ?? me?.workspaces[0];

  useEffect(() => {
    const handler = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  if (!current) return null;

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2.5 rounded-xl border border-line bg-surface px-2.5 py-2 text-left shadow-card transition-all duration-200 hover:border-muted/40 hover:shadow-lift"
      >
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary text-[11px] font-semibold text-on-primary shadow-sm">
          {current.name.slice(0, 2).toUpperCase()}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-fg">{current.name}</span>
          <span className="block truncate text-[11px] text-muted">{current.planName} plan</span>
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" />
      </button>
      {open ? (
        <div className="absolute left-0 right-0 top-full z-30 mt-1.5 overflow-hidden rounded-xl border border-line bg-surface shadow-pop animate-scale-in">
          <div className="max-h-64 overflow-y-auto py-1">
            {me?.workspaces.map((workspace) => (
              <button
                key={workspace.id}
                onClick={async () => {
                  setOpen(false);
                  if (workspace.id !== current.id) await switchWorkspace(workspace.id);
                }}
                className={cn(
                  'flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] transition-colors hover:bg-elevated',
                  workspace.id === current.id ? 'text-primary' : 'text-fg',
                )}
              >
                <Building2 className="h-3.5 w-3.5" />
                <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
                <span className="text-[11px] text-muted">{workspace.role.replace('_', ' ')}</span>
              </button>
            ))}
          </div>
          <Link
            to="/onboarding"
            className="block border-t border-line px-3 py-2 text-[12px] text-muted transition-colors hover:bg-elevated hover:text-fg"
          >
            + Create another workspace
          </Link>
        </div>
      ) : null}
    </div>
  );
}

function Notifications() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const { data } = useQuery<{ notifications: any[]; unread: number }>({
    queryKey: ['notifications'],
    queryFn: () => api('/dashboard/notifications'),
    refetchInterval: 60_000,
  });

  useEffect(() => {
    const handler = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const markRead = async () => {
    await api('/dashboard/notifications/read', { method: 'POST', body: {} }).catch(() => {});
  };

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => {
          setOpen((value) => !value);
          if (!open) void markRead();
        }}
        className="relative rounded-lg border border-line bg-surface p-2 text-muted transition-colors hover:text-fg"
        aria-label="Notifications"
      >
        <Bell className="h-4 w-4" />
        {data?.unread ? (
          <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold text-ink">
            {data.unread > 9 ? '9+' : data.unread}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="absolute right-0 top-full z-30 mt-1.5 w-80 overflow-hidden rounded-xl border border-line bg-surface shadow-pop animate-scale-in">
          <div className="border-b border-line px-3 py-2 text-[12px] font-medium text-muted">Notifications</div>
          <div className="max-h-80 overflow-y-auto">
            {(data?.notifications ?? []).length === 0 ? (
              <p className="px-3 py-6 text-center text-[12px] text-muted">No notifications yet.</p>
            ) : (
              data?.notifications.map((notification) => (
                <div key={notification.id} className="border-b border-line/60 px-3 py-2.5 last:border-0">
                  <p className="text-[13px] font-medium text-fg">{notification.title}</p>
                  {notification.body ? <p className="mt-0.5 line-clamp-3 text-xs text-muted">{notification.body}</p> : null}
                  <p className="mt-1 text-[11px] text-muted/70">{timeAgo(notification.created_at)}</p>
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function UserMenu() {
  const { me, logout } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handler = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  if (!me?.user) return null;
  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen((value) => !value)} className="flex items-center gap-2 rounded-lg p-1 hover:bg-elevated">
        <Avatar name={me.user.name} size={30} />
        <ChevronDown className="hidden h-3 w-3 text-muted sm:block" />
      </button>
      {open ? (
        <div className="absolute right-0 top-full z-30 mt-1.5 w-56 overflow-hidden rounded-xl border border-line bg-surface shadow-pop animate-scale-in">
          <div className="border-b border-line px-3 py-2.5">
            <p className="truncate text-[13px] font-medium text-fg">{me.user.name}</p>
            <p className="truncate text-[11px] text-muted">{me.user.email}</p>
          </div>
          <Link to="/app/settings" className="block px-3 py-2 text-[13px] text-fg hover:bg-elevated">
            Account settings
          </Link>
          {me.user.isPlatformAdmin ? (
            <Link to="/app/admin" className="block px-3 py-2 text-[13px] text-fg hover:bg-elevated">
              Platform admin
            </Link>
          ) : null}
          <button
            onClick={async () => {
              await logout();
              navigate('/login');
            }}
            className="flex w-full items-center gap-2 border-t border-line px-3 py-2 text-left text-[13px] text-muted hover:bg-elevated hover:text-fg"
          >
            <LogOut className="h-3.5 w-3.5" /> Sign out
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function DashboardLayout({ children }: { children: ReactNode }) {
  const { me, can, loading } = useAuth();
  const location = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  const nav = useMemo(() => WORKSPACE_NAV, []);
  const isAdminArea = location.pathname.startsWith('/app/admin');

  return (
    <div className="min-h-dvh bg-canvas">
      {/* sidebar */}
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-40 flex w-[248px] flex-col border-r border-line bg-surface shadow-[1px_0_0_rgba(10,10,10,0.02),8px_0_32px_-16px_rgba(10,10,10,0.08)] transition-transform duration-300 lg:translate-x-0',
          mobileOpen ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <div className="flex h-[60px] items-center justify-between px-4">
          <Logo />
          <button className="text-muted lg:hidden" onClick={() => setMobileOpen(false)} aria-label="Close navigation">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="px-3 pb-1">
          <WorkspaceSwitcher />
        </div>
        <nav className="flex-1 overflow-y-auto px-2.5 py-3">
          {nav.map((group) => {
            const items = group.items.filter((item) => {
              if (item.to === '/app/agents') return can('agent.read');
              if (item.to === '/app/knowledge') return can('knowledge.read');
              if (item.to === '/app/documents') return can('document.read');
              if (item.to === '/app/providers' || item.to === '/app/voice') return can('provider.read') || can('voice.read');
              if (item.to === '/app/tools' || item.to === '/app/integrations' || item.to === '/app/integrations/google-workspace') return can('tool.read') || can('integration.read');
              if (item.to === '/app/integrations/telegram') return can('deployment.read');
              if (item.to === '/app/automations') return can('workflow.read');
              if (item.to === '/app/delivery') return can('deployment.read');
              if (item.to === '/app/deployments') return can('deployment.read') || can('apikey.read');
              if (item.to === '/app/applications') return can('application.read');
              if (item.to === '/app/usage') return can('usage.read');
              if (item.to === '/app/team') return can('member.read');
              if (item.to === '/app/billing') return can('billing.read');
              return true;
            });
            if (!items.length) return null;
            return (
              <div key={group.title} className="mb-4">
                <p className="px-2 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted/70">{group.title}</p>
                <ul className="space-y-0.5">
                  {items.map((item) => (
                    <li key={item.to}>
                      <NavLink
                        to={item.to}
                        end={item.end}
                                                  className={({ isActive }) =>
                            cn(
                              'group relative flex items-center gap-2.5 rounded-full px-3 py-[7px] text-[13px] font-medium transition-all duration-200',
                              isActive
                                ? 'bg-primary text-on-primary shadow-[0_2px_10px_-2px_rgba(10,10,10,0.45)]'
                                : 'text-muted hover:bg-elevated hover:text-fg',
                            )
                          }
                      >
                        {item.icon}
                        <span className="flex-1">{item.label}</span>
                      </NavLink>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}

          {me?.user?.isPlatformAdmin ? (
            <div className="mb-2">
              <p className="px-2 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted/70">Platform</p>
              <NavLink
                to="/app/admin"
                className={({ isActive }) =>
                  cn(
                    'flex items-center gap-2.5 rounded-full px-3 py-[7px] text-[13px] font-medium transition-all duration-200',
                    isActive ? 'bg-primary text-on-primary shadow-[0_2px_10px_-2px_rgba(10,10,10,0.45)]' : 'text-muted hover:bg-elevated hover:text-fg',
                  )
                }
              >
                <ShieldCheck className="h-4 w-4" />
                Administration
              </NavLink>
            </div>
          ) : null}
        </nav>
        <div className="border-t border-line p-3">
          {me?.currentOrg ? (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-canvas px-3 py-2.5">
              <div className="min-w-0">
                <p className="truncate text-[11px] uppercase tracking-wide text-muted">Plan</p>
                <p className="truncate text-[13px] font-medium text-fg">{me.currentOrg.plan_name}</p>
              </div>
              <Link to="/app/billing">
                <Badge tone="accent">Manage</Badge>
              </Link>
            </div>
          ) : null}
        </div>
      </aside>

      {mobileOpen ? (
        <div className="fixed inset-0 z-30 bg-primary/25 backdrop-blur-sm lg:hidden" onClick={() => setMobileOpen(false)} aria-hidden />
      ) : null}

      <div className="lg:pl-[248px]">
        <header className="sticky top-0 z-20 flex h-[60px] items-center gap-3 border-b border-line/80 bg-canvas/85 px-4 backdrop-blur-xl sm:px-6">
          <button className="text-muted lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open navigation">
            <Menu className="h-5 w-5" />
          </button>
          <div className="hidden items-center gap-1.5 text-[12px] text-muted sm:flex">
            {isAdminArea ? (
              <>
                <ShieldCheck className="h-3.5 w-3.5 text-muted" />
                Platform administration
              </>
            ) : (
              <>
                <Activity className="h-3.5 w-3.5 text-muted" />
                {me?.currentOrg?.name ?? 'Workspace'}
                <span className="text-muted/40">/</span>
                <span className="text-fg/80">{loading ? '…' : me?.role?.replace('_', ' ')}</span>
              </>
            )}
          </div>
          <div className="ml-auto flex items-center gap-2">
            <Link to="/app/agents/new" className="hidden sm:block">
              <Button size="sm" variant="primary" icon={<Bot className="h-3.5 w-3.5" />}>
                New agent
              </Button>
            </Link>
            <ThemeToggle />
            <Notifications />
            <UserMenu />
          </div>
        </header>
        <main className="mx-auto w-full max-w-[1400px] animate-fade-up px-4 py-6 sm:px-6 lg:py-8">{children}</main>
      </div>
    </div>
  );
}

export function AdminTabs({ active }: { active: string }) {
  const tabs = [
    { id: '', label: 'Overview', icon: <Gauge className="h-3.5 w-3.5" /> },
    { id: 'organizations', label: 'Organisations', icon: <Building2 className="h-3.5 w-3.5" /> },
    { id: 'users', label: 'Users', icon: <Users className="h-3.5 w-3.5" /> },
    { id: 'agents', label: 'Agents', icon: <Bot className="h-3.5 w-3.5" /> },
    { id: 'usage', label: 'Usage', icon: <Activity className="h-3.5 w-3.5" /> },
    { id: 'deletions', label: 'Deletions', icon: <ShieldCheck className="h-3.5 w-3.5" /> },
    { id: 'integrations', label: 'Integrations', icon: <Plug className="h-3.5 w-3.5" /> },
    { id: 'configuration', label: 'Configuration', icon: <Settings className="h-3.5 w-3.5" /> },
    { id: 'telegram', label: 'Telegram', icon: <Send className="h-3.5 w-3.5" /> },
    { id: 'plans', label: 'Plans', icon: <CreditCard className="h-3.5 w-3.5" /> },
    { id: 'providers', label: 'Providers', icon: <Sparkles className="h-3.5 w-3.5" /> },
    { id: 'catalog', label: 'Catalog', icon: <Plug className="h-3.5 w-3.5" /> },
    { id: 'ocr', label: 'OCR engine', icon: <ScanText className="h-3.5 w-3.5" /> },
    { id: 'runtime', label: 'Runtime', icon: <Activity className="h-3.5 w-3.5" /> },
    { id: 'health', label: 'System health', icon: <Activity className="h-3.5 w-3.5" /> },
    { id: 'audit', label: 'Audit log', icon: <ShieldCheck className="h-3.5 w-3.5" /> },
    { id: 'settings', label: 'Settings', icon: <Settings className="h-3.5 w-3.5" /> },
  ];
  return (
    <div className="flex flex-wrap gap-1 rounded-full border border-line bg-surface p-1 shadow-card">
      {tabs.map((tab) => {
        const to = tab.id ? `/app/admin/${tab.id}` : '/app/admin';
        return (
          <NavLink
            key={tab.id || 'overview'}
            to={to}
            end={!tab.id}
            className={({ isActive }) =>
              cn(
                'flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium transition-all duration-200',
                isActive || (!tab.id && active === '') ? 'bg-primary text-on-primary shadow-sm' : 'text-muted hover:bg-elevated hover:text-fg',
              )
            }
          >
            {tab.icon}
            {tab.label}
          </NavLink>
        );
      })}
    </div>
  );
}
