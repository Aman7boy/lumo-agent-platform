import type { RequestHandler } from 'express';
import { config } from '../config.js';
import { dbOne } from '../db/index.js';
import { parseCookies } from '../lib/cookies.js';
import { csrfTokenForSession, sha256, timingSafeEqualString } from '../lib/crypto.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { assertPermission, type Permission } from '../lib/rbac.js';
import { resolveSession } from '../services/auth.js';
import { getSecurityPolicy } from '../services/security.js';
import { resolveMembership } from '../services/organizations.js';
import type { AuthContext, OrgRole } from '../types.js';
import { patchTrace } from '../lib/request-context.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/**
 * Exact paths that must work without a CSRF token even when a session exists
 * (signing in again, or signing up a second account). Matched exactly so
 * authenticated routes such as POST /api/auth/me/password stay protected.
 */
const AUTH_EXEMPT_PATHS = new Set(['/api/auth/login', '/api/auth/register', '/api/auth/mfa/challenge', '/api/auth/logout']);

function orgIdFromRequest(req: any): string | null {
  const header = req.headers['x-org-id'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const query = req.query?.org_id;
  if (typeof query === 'string' && query.trim()) return query.trim();
  return null;
}

/** Resolves the session cookie, CSRF token, tenant and role for every request. */
export const attachAuth: RequestHandler = asyncHandler(async (req, res, next) => {
  const cookies = parseCookies(req.headers.cookie);
  const auth: AuthContext = {
    user: null,
    sessionId: null,
    apiKeyId: null,
    orgId: null,
    role: null,
    orgStatus: null,
    csrfToken: cookies[config.csrfCookieName] ?? null,
  };
  req.auth = auth;

  const sessionToken = cookies[config.cookieName];
  if (sessionToken) {
    const session = await resolveSession(sessionToken);
    if (session) {
      auth.user = session.user;
      auth.sessionId = session.sessionId;
      patchTrace({
        userId: session.user.id,
        sessionId: session.sessionId,
        tokenAgeSeconds: session.tokenAgeSeconds,
        tokenExpiresAt: session.expiresAt,
      });
    }
  }

  // Skip CSRF validation only for the exact login/register paths, which must work
  // regardless of prior session state. Every other route stays protected.
  // The expected token is derived from the session token, not read from a
  // second cookie: the browser can drop or fail to send `nexus_csrf`
  // independently of the (HttpOnly) session cookie, and comparing the header
  // against that cookie is what made every mutation fail with 403 after a
  // few minutes while the session stayed valid.
  const isAuthRoute = AUTH_EXEMPT_PATHS.has(req.path);
  // Public surfaces (agent links, widgets, webhooks, Telegram webhooks) are
  // called by visitors and external providers. A signed-in browser session
  // must not require a CSRF header or block them with workspace checks.
  const isPublicApi = req.path === '/api/public' || req.path.startsWith('/api/public/');
  if (auth.user && !isPublicApi && !SAFE_METHODS.has(req.method) && !isAuthRoute) {
    const headerToken = req.headers['x-csrf-token'];
    const expected = sessionToken ? csrfTokenForSession(sessionToken) : null;
    if (
      typeof headerToken !== 'string' ||
      !headerToken ||
      !expected ||
      !timingSafeEqualString(headerToken, expected)
    ) {
      throw new ApiError(403, 'Invalid or missing CSRF token. Reload the page or sign in again, then retry.', 'csrf_failed', undefined, 'csrf_failed');
    }
  }

  if (auth.user && !isPublicApi) {
    const requestedOrg = orgIdFromRequest(req);
    if (requestedOrg) {
      const membership = await resolveMembership(auth.user.id, requestedOrg);
      if (!membership) {
        patchTrace({ workspaceId: requestedOrg });
        // A stale or revoked workspace id must not lock the account out. The
        // client recognises this code, drops its stored id and retries once.
        throw new ApiError(
          403,
          'That workspace is no longer available to this account. The app cleared it and will use your current workspace.',
          'unknown_org',
          undefined,
          'unknown_org',
        );
      }
      patchTrace({ workspaceId: membership.orgId });
      auth.orgId = membership.orgId;
      auth.role = membership.role;
      auth.orgStatus = membership.orgStatus;
      auth.orgType = membership.orgType;
      auth.orgParentId = membership.parentWorkspaceId;
      auth.integrationIdentity = membership.integrationIdentity;
    } else {
      const first = await dbOne<{
        org_id: string; role: OrgRole; status: string;
        workspace_type: string; parent_workspace_id: string | null; integration_identity: string;
      }>(
        `SELECT om.org_id, om.role, o.status, o.workspace_type, o.parent_workspace_id, o.integration_identity
         FROM organization_members om
         JOIN organizations o ON o.id = om.org_id
         WHERE om.user_id = $1 AND om.status = 'active' AND o.deleted_at IS NULL
         ORDER BY om.created_at ASC LIMIT 1`,
        [auth.user.id],
      );
      if (first) {
        patchTrace({ workspaceId: first.org_id });
        auth.orgId = first.org_id;
        auth.role = first.role;
        auth.orgStatus = first.status;
        auth.orgType = first.workspace_type as AuthContext['orgType'];
        auth.orgParentId = first.parent_workspace_id;
        auth.integrationIdentity = first.integration_identity;
      }
    }
  }

  if (auth.user && !isPublicApi && !auth.user.emailVerified && !req.path.startsWith('/api/auth/')) {
    // Policy-driven: only enforced when the operator turns it on, so existing
    // customers are never locked out by an upgrade.
    const policy = await getSecurityPolicy();
    if (policy.requireEmailVerification) {
      throw new ApiError(403, 'Verify your email address to continue. Check your inbox or resend the link.', 'email_unverified', undefined, 'email_unverified');
    }
  }

  // Trace the agent id when the route names one. This is an id only, never a secret.
  const agentParam = (req.params as Record<string, string> | undefined)?.agentId
    ?? (req.params as Record<string, string> | undefined)?.id;
  if (typeof agentParam === 'string' && agentParam) patchTrace({ agentId: agentParam });

  // Platform staff keep the console reachable for a suspended workspace; the
  // tenant's own product surface stays blocked for everyone.
  const staffConsole = Boolean(auth.user?.isPlatformAdmin) && req.path.startsWith('/api/admin');
  if (auth.orgId && auth.orgStatus === 'suspended' && !staffConsole && !isPublicApi) {
    throw ApiError.forbidden('This workspace is suspended. Contact platform support.', 'workspace_suspended');
  }

  next();
});

export interface TenantContext {
  workspaceId: string;
  userId: string;
  role: 'OWNER' | 'ADMIN' | 'AGENT_MANAGER' | 'MEMBER' | 'VIEWER';
  workspaceType: 'INDIVIDUAL' | 'BUSINESS' | 'AGENCY';
  parentWorkspaceId: string | null;
  integrationIdentity: string;
  isPlatformOwner: boolean;
}

/** Fields every tenant service receives; `withTenant` enforces them by RLS. */
export function tenantContextOf(req: any): TenantContext {
  const roleMap: Record<string, TenantContext['role']> = {
    owner: 'OWNER', admin: 'ADMIN', agent_manager: 'AGENT_MANAGER', member: 'MEMBER', viewer: 'VIEWER',
  };
  const role = roleMap[String(req.auth.role ?? 'viewer')] ?? 'VIEWER';
  return {
    workspaceId: req.auth.orgId as string,
    userId: req.auth.user!.id,
    role,
    workspaceType: (String(req.auth.orgType ?? 'BUSINESS').toUpperCase() === 'INDIVIDUAL' ? 'INDIVIDUAL' : String(req.auth.orgType ?? '').toUpperCase() === 'AGENCY' ? 'AGENCY' : 'BUSINESS') as TenantContext['workspaceType'],
    parentWorkspaceId: req.auth.orgParentId ?? null,
    integrationIdentity: req.auth.integrationIdentity ?? (req.auth.orgId ? `workspace_${String(req.auth.orgId).replace(/-/g, '')}` : ''),
    isPlatformOwner: Boolean(req.auth.user?.isPlatformOwner),
  };
}

export const requireAuth: RequestHandler = (req, _res, next) => {
  if (!req.auth?.user) {
    next(ApiError.unauthorized());
    return;
  }
  next();
};

export const requireOrg: RequestHandler = (req, _res, next) => {
  if (!req.auth?.orgId) {
    next(new ApiError(400, 'No workspace is selected for this request. Select a workspace, then retry.', 'workspace_not_selected', undefined, 'workspace_not_selected'));
    return;
  }
  next();
};

export function requirePermission(permission: Permission): RequestHandler {
  return (req, _res, next) => {
    try {
      assertPermission(req.auth?.role ?? null, permission);
      next();
    } catch (error) {
      next(error);
    }
  };
}

export const requirePlatformAdmin: RequestHandler = (req, _res, next) => {
  if (!req.auth?.user) {
    next(ApiError.unauthorized());
    return;
  }
  if (!req.auth.user.isPlatformAdmin) {
    next(ApiError.forbidden('Platform administrator access required. Sign in with a platform administrator account.', 'platform_admin_required'));
    return;
  }
  next();
};

export interface ApiKeyContext {
  apiKeyId: string;
  orgId: string;
  scopes: string[];
}

/** Bearer API key authentication for the public integration API. */
export const authenticateApiKey: RequestHandler = asyncHandler(async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new ApiError(401, 'Missing bearer API key', 'unauthorized');
  }
  const token = header.slice(7).trim();
  const row = await dbOne<{ id: string; org_id: string; scopes: string[]; revoked_at: string | null }>(
    'SELECT id, org_id, scopes, revoked_at FROM api_keys WHERE key_hash = $1',
    [sha256(token)],
  );
  if (!row || row.revoked_at) throw new ApiError(401, 'Invalid API key', 'unauthorized');
  const org = await dbOne<{ status: string }>('SELECT status FROM organizations WHERE id = $1', [row.org_id]);
  if (!org || org.status !== 'active') throw new ApiError(403, 'Workspace is suspended', 'workspace_suspended', undefined, 'workspace_suspended');
  await dbOne('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [row.id]);
  req.auth = {
    user: null,
    sessionId: null,
    apiKeyId: row.id,
    orgId: row.org_id,
    role: 'agent_manager',
    orgStatus: org.status,
    csrfToken: null,
  };
  (req as any).apiScopes = row.scopes;
  next();
});

export function requireScope(scope: string): RequestHandler {
  return (req, _res, next) => {
    const scopes = ((req as any).apiScopes as string[] | undefined) ?? [];
    if (!scopes.includes(scope)) {
      next(ApiError.forbidden(`API key is missing the ${scope} scope. Create a key with that scope in Settings.`, `api_key_scope_${scope}`));
      return;
    }
    next();
  };
}
