export type OrgRole = 'owner' | 'admin' | 'agent_manager' | 'member' | 'viewer';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  isPlatformAdmin: boolean;
  isPlatformOwner?: boolean;
  emailVerified?: boolean;
  mfaEnabled?: boolean;
}

export interface AuthContext {
  user: AuthUser | null;
  sessionId: string | null;
  apiKeyId: string | null;
  /** The active workspace id (organization id). */
  orgId: string | null;
  role: OrgRole | null;
  orgStatus: string | null;
  csrfToken: string | null;
  /** Workspace kind and the hidden outside identity. Never sent to clients. */
  orgType?: 'individual' | 'business' | 'agency' | null;
  orgParentId?: string | null;
  integrationIdentity?: string | null;
}

declare global {
  namespace Express {
    interface Request {
      auth: AuthContext;
    }
  }
}

export {};
