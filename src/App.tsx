import { useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, RequireAuth, useAuth } from './lib/auth';
import { documentTitle, useBrandName } from './lib/brand';
import { DashboardLayout } from './components/layout';
import { FullPageLoader } from './components/ui';
import LandingPage from './pages/landing';
import { InvitePage, LoginPage, OnboardingPage, RegisterPage } from './pages/auth';
import { ForgotPasswordPage, ResetPasswordPage, VerifyEmailPage } from './pages/account-recovery';
import OverviewPage from './pages/overview';
import AgentsPage from './pages/agents';
import AgentBuilderPage from './pages/agent-builder';
import ConversationsPage from './pages/conversations';
import KnowledgePage from './pages/knowledge';
import DocumentsPage from './pages/documents';
import { ProvidersPage, VoicePage } from './pages/providers';
import ConfigurationPage, { AdminConfigurationPage } from './pages/configuration';
import { ToolsPage } from './pages/tools';
import IntegrationsCenterPage from './pages/integrations';
import GoogleWorkspacePage from './pages/google-workspace';
import TelegramCenterPage from './pages/telegram-center';
import AutomationsPage from './pages/automations';
import DeploymentsPage from './pages/deployments';
import UsagePage from './pages/usage';
import TeamPage from './pages/team';
import BillingPage from './pages/billing';
import SettingsPage from './pages/settings';
import AdminPage from './pages/admin';
import AdminOrganizationPage from './pages/admin-organization';
import AdminAgentsPage from './pages/admin-agents';
import AdminUsagePage from './pages/admin-usage';
import AdminDeletionsPage from './pages/admin-deletions';
import AdminIntegrationsPage from './pages/admin-integrations';
import AdminTelegramPage from './pages/admin-telegram';
import AdminOcrPage from './pages/admin-ocr';
import AdminRuntimePage from './pages/admin-runtime';
import ApplicationsPage from './pages/applications';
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
  // The platform owner console is platform-wide and does not need a workspace,
  // so a platform administrator can open it before creating one.
  const isPlatformConsole = me.user.isPlatformAdmin && location.pathname.startsWith('/app/admin');
  if (!me.workspaces.length && !location.pathname.startsWith('/onboarding') && !isPlatformConsole) {
    return <Navigate to="/onboarding" replace />;
  }
  return <>{children}</>;
}

function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-canvas px-6 text-center">
      <p className="font-mono text-xs uppercase tracking-widest text-muted">404</p>
      <h1 className="text-2xl font-semibold">This page doesn't exist</h1>
      <p className="max-w-md text-sm text-muted">
        The link may be outdated, or the agent or workspace it pointed to was removed.
      </p>
      <a href="/app" className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary rounded-full">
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
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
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
                    <Route path="documents" element={<DocumentsPage />} />
                    <Route path="providers" element={<ProvidersPage />} />
                    <Route path="voice" element={<VoicePage />} />
                    <Route path="configuration" element={<ConfigurationPage />} />
                    <Route path="tools" element={<ToolsPage />} />
                    <Route path="integrations" element={<IntegrationsCenterPage />} />
                    <Route path="integrations/google-workspace" element={<GoogleWorkspacePage />} />
                    <Route path="integrations/telegram" element={<TelegramCenterPage />} />
                    <Route path="automations" element={<AutomationsPage />} />
                    <Route path="deployments" element={<DeploymentsPage />} />
                    <Route path="applications" element={<ApplicationsPage />} />
                    <Route path="delivery" element={<DeliveryPage />} />
                    <Route path="usage" element={<UsagePage />} />
                    <Route path="team" element={<TeamPage />} />
                    <Route path="billing" element={<BillingPage />} />
                    <Route path="settings" element={<SettingsPage />} />
                    <Route path="admin" element={<AdminPage />} />
                    <Route path="admin/telegram" element={<AdminTelegramPage />} />
                    <Route path="admin/ocr" element={<AdminOcrPage />} />
                    <Route path="admin/runtime" element={<AdminRuntimePage />} />
                    <Route path="admin/:section" element={<AdminPage />} />
                    <Route path="admin/organizations/:orgId" element={<AdminOrganizationPage />} />
                    <Route path="admin/agents" element={<AdminAgentsPage />} />
                    <Route path="admin/usage" element={<AdminUsagePage />} />
                    <Route path="admin/deletions" element={<AdminDeletionsPage />} />
                    <Route path="admin/integrations" element={<AdminIntegrationsPage />} />
                    <Route path="admin/configuration" element={<AdminConfigurationPage />} />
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
