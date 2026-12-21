import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, useLocation } from 'react-router-dom';
import { api, forgetCsrfToken, getStoredOrgId, rememberCsrfToken, storeOrgId } from './api';
import { FullPageLoader } from '../components/ui';

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  role: 'owner' | 'admin' | 'agent_manager' | 'member' | 'viewer';
  planId: string;
  planName: string;
  status: string;
  memberCount?: number;
  agentCount?: number;
}

export interface Me {
  user: {
    id: string;
    email: string;
    name: string;
    isPlatformAdmin: boolean;
    isPlatformOwner?: boolean;
    emailVerified?: boolean;
    mfaEnabled?: boolean;
  } | null;
  workspaces: Workspace[];
  currentOrg: {
    id: string;
    name: string;
    slug: string;
    plan_id: string;
    plan_name: string;
    role: string;
    status: string;
  } | null;
  role: Workspace['role'] | null;
  permissions: string[];
  csrfToken: string | null;
  platform: {
    name: string;
    signupEnabled: boolean;
    billingConfigured: boolean;
    paymentProvider: string;
    requireEmailVerification?: boolean;
    emailConfigured?: boolean;
  };
}

interface AuthContextValue {
  me: Me | undefined;
  loading: boolean;
  refresh: () => Promise<void>;
  switchWorkspace: (orgId: string) => Promise<void>;
  logout: () => Promise<void>;
  can: (permission: string) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { data, isLoading, refetch } = useQuery<Me>({
    queryKey: ['me'],
    queryFn: () => api<Me>('/auth/me'),
    staleTime: 20_000,
    retry: false,
  });

  // Keep the requested workspace in sync with the server's resolved one.
  useEffect(() => {
    rememberCsrfToken(data?.csrfToken);
    if (!data?.workspaces?.length) {
      if (data && !data.user) storeOrgId(null);
      return;
    }
    const stored = getStoredOrgId();
    const valid = stored && data.workspaces.some((workspace) => workspace.id === stored);
    if (!valid) {
      const next = data.currentOrg?.id ?? data.workspaces[0]!.id;
      storeOrgId(next);
      if (data.currentOrg?.id !== next) void refetch();
    }
  }, [data, refetch]);

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries();
    await refetch();
  }, [queryClient, refetch]);

  const switchWorkspace = useCallback(
    async (orgId: string) => {
      storeOrgId(orgId);
      await queryClient.invalidateQueries();
      await refetch();
    },
    [queryClient, refetch],
  );

  const logout = useCallback(async () => {
    await api('/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    forgetCsrfToken();
    storeOrgId(null);
    queryClient.clear();
    await refetch();
  }, [queryClient, refetch]);

  const value = useMemo<AuthContextValue>(
    () => ({
      me: data,
      loading: isLoading,
      refresh,
      switchWorkspace,
      logout,
      can: (permission: string) => Boolean(data?.permissions?.includes(permission)),
    }),
    [data, isLoading, refresh, switchWorkspace, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthProvider');
  return context;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { me, loading } = useAuth();
  const location = useLocation();
  if (loading) return <FullPageLoader label="Loading workspace" />;
  if (!me?.user) {
    const next = encodeURIComponent(location.pathname);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  return <>{children}</>;
}

export function RequirePermission({ permission, children }: { permission: string; children: ReactNode }) {
  const { can } = useAuth();
  if (!can(permission)) {
    return (
      <div className="mx-auto max-w-xl rounded-xl border border-line bg-surface p-8 text-center">
        <h2 className="text-lg font-semibold">You don't have access to this area</h2>
        <p className="mt-2 text-sm text-muted">
          Your workspace role does not include the <span className="font-mono text-fg">{permission}</span> permission. Ask a
          workspace administrator to change your role.
        </p>
      </div>
    );
  }
  return <>{children}</>;
}
