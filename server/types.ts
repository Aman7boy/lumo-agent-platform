export type OrgRole = 'owner' | 'admin' | 'agent_manager' | 'member' | 'viewer';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  isPlatformAdmin: boolean;
}

export interface AuthContext {
  user: AuthUser | null;
  sessionId: string | null;
  apiKeyId: string | null;
  orgId: string | null;
  role: OrgRole | null;
  orgStatus: string | null;
  csrfToken: string | null;
}

declare global {
  namespace Express {
    interface Request {
      auth: AuthContext;
    }
  }
}

export {};
