import { useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, RequireAuth, useAuth } from './lib/auth';
import { documentTitle, useBrandName } from './lib/brand';
import { DashboardLayout } from './components/layout';
import { FullPageLoader } from './components/ui';
import LandingPage from './pages/landing';
import { InvitePage, LoginPage, OnboardingPage, RegisterPage } from './pages/auth';
import OverviewPage from './pages/overview';
import AgentsPage from './pages/agents';
import AgentBuilderPage from './pages/agent-builder';
import ConversationsPage from './pages/conversations';
import KnowledgePage from './pages/knowledge';
import { ProvidersPage, VoicePage } from './pages/providers';
import { ToolsPage, IntegrationsPage } from './pages/tools';
import AutomationsPage from './pages/automations';
import DeploymentsPage from './pages/deployments';
import UsagePage from './pages/usage';
import TeamPage from './pages/team';
import BillingPage from './pages/billing';
import SettingsPage from './pages/settings';
import AdminPage from './pages/admin';
import PublicChatPage from './pages/public-chat';
import DeliveryPage from './pages/delivery';
import ClientAgentPage from './pages/client-agent';
import OnboardPage from './pages/onboard';

function DocumentTitle() {
  const brandName = useBrandName();
  const location = useLocation();
  useEffect(() => {
    document.title = documentTitle(location.pathname, brandName);
  }, [location.pathname, brandName]);
  return null;
}

function WorkspaceGate({ children }: { children: React.ReactNode }) {
  const { me, loading } = useAuth();
  const location = useLocation();
  if (loading) return <FullPageLoader label="Loading workspace" />;
  if (!me?.user) return <Navigate to="/login" replace />;
  if (!me.workspaces.length && !location.pathname.startsWith('/onboarding')) {
    return <Navigate to="/onboarding" replace />;
  }
  return <>{children}</>;
}

function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-ink px-6 text-center">
      <p className="font-mono text-xs uppercase tracking-widest text-primary">404</p>
      <h1 className="text-2xl font-semibold">This page doesn't exist</h1>
      <p className="max-w-md text-sm text-muted">
        The link may be outdated, or the agent or workspace it pointed to was removed.
      </p>
      <a href="/app" className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-ink">
        Back to the dashboard
      </a>
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <DocumentTitle />
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/invite/:token" element={<InvitePage />} />
        <Route
          path="/onboarding"
          element={
            <RequireAuth>
              <OnboardingPage />
            </RequireAuth>
          }
        />
        <Route path="/chat/:key" element={<PublicChatPage />} />
        <Route path="/embed/:key" element={<PublicChatPage embed />} />
        <Route path="/a/:key" element={<ClientAgentPage />} />
        <Route path="/onboard/:token" element={<OnboardPage />} />
        <Route
          path="/app/*"
          element={
            <RequireAuth>
              <WorkspaceGate>
                <DashboardLayout>
                  <Routes>
                    <Route index element={<OverviewPage />} />
                    <Route path="agents" element={<AgentsPage />} />
                    <Route path="agents/new" element={<AgentBuilderPage />} />
                    <Route path="agents/:agentId" element={<AgentBuilderPage />} />
                    <Route path="conversations" element={<ConversationsPage />} />
                    <Route path="conversations/:conversationId" element={<ConversationsPage />} />
                    <Route path="knowledge" element={<KnowledgePage />} />
                    <Route path="providers" element={<ProvidersPage />} />
                    <Route path="voice" element={<VoicePage />} />
                    <Route path="tools" element={<ToolsPage />} />
                    <Route path="integrations" element={<IntegrationsPage />} />
                    <Route path="automations" element={<AutomationsPage />} />
                    <Route path="delivery" element={<DeliveryPage />} />
                    <Route path="deployments" element={<DeploymentsPage />} />
                    <Route path="usage" element={<UsagePage />} />
                    <Route path="team" element={<TeamPage />} />
                    <Route path="billing" element={<BillingPage />} />
                    <Route path="settings" element={<SettingsPage />} />
                    <Route path="admin" element={<AdminPage />} />
                    <Route path="admin/:section" element={<AdminPage />} />
                    <Route path="*" element={<NotFound />} />
                  </Routes>
                </DashboardLayout>
              </WorkspaceGate>
            </RequireAuth>
          }
        />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </AuthProvider>
  );
}
