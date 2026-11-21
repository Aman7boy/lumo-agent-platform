import type { RequestHandler } from 'express';
import { config } from '../config.js';
import { dbOne } from '../db/index.js';
import { parseCookies } from '../lib/cookies.js';
import { sha256, timingSafeEqualString } from '../lib/crypto.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { assertPermission, type Permission } from '../lib/rbac.js';
import { resolveSession } from '../services/auth.js';
import { resolveMembership } from '../services/organizations.js';
import type { AuthContext, OrgRole } from '../types.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/**
 * Exact paths that must work without a CSRF token even when a session exists
 * (signing in again, or signing up a second account). Matched exactly so
 * authenticated routes such as POST /api/auth/me/password stay protected.
 */
const AUTH_EXEMPT_PATHS = new Set(['/api/auth/login', '/api/auth/register']);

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
    }
  }

  // Skip CSRF validation only for the exact login/register paths, which must work
  // regardless of prior session state. Every other route stays protected.
  const isAuthRoute = AUTH_EXEMPT_PATHS.has(req.path);
  if (auth.user && !SAFE_METHODS.has(req.method) && !isAuthRoute) {
    const headerToken = req.headers['x-csrf-token'];
    if (typeof headerToken !== 'string' || !auth.csrfToken || !timingSafeEqualString(headerToken, auth.csrfToken)) {
      throw new ApiError(403, 'Invalid or missing CSRF token', 'csrf_failed');
    }
  }

  if (auth.user) {
    const requestedOrg = orgIdFromRequest(req);
    if (requestedOrg) {
      const membership = await resolveMembership(auth.user.id, requestedOrg);
      if (!membership) {
        // A stale or revoked workspace id must not lock the account out. The
        // client recognises this code, drops its stored id and retries once.
        throw new ApiError(
          403,
          'That workspace is no longer available to this account',
          'unknown_org',
        );
      }
      auth.orgId = membership.orgId;
      auth.role = membership.role;
      auth.orgStatus = membership.orgStatus;
    } else {
      const first = await dbOne<{ org_id: string; role: OrgRole; status: string }>(
        `SELECT om.org_id, om.role, o.status FROM organization_members om
         JOIN organizations o ON o.id = om.org_id
         WHERE om.user_id = $1 AND om.status = 'active'
         ORDER BY om.created_at ASC LIMIT 1`,
        [auth.user.id],
      );
      if (first) {
        auth.orgId = first.org_id;
        auth.role = first.role;
        auth.orgStatus = first.status;
      }
    }
  }

  if (auth.orgId && auth.orgStatus === 'suspended') {
    throw ApiError.forbidden('This workspace is suspended. Contact platform support.');
  }

  next();
});

export const requireAuth: RequestHandler = (req, _res, next) => {
  if (!req.auth?.user) {
    next(ApiError.unauthorized());
    return;
  }
  next();
};

export const requireOrg: RequestHandler = (req, _res, next) => {
  if (!req.auth?.orgId) {
    next(ApiError.badRequest('Select a workspace first'));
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
    next(ApiError.forbidden('Platform administrator access required'));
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
  if (!org || org.status !== 'active') throw new ApiError(403, 'Workspace is suspended', 'forbidden');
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
      next(ApiError.forbidden(`API key is missing the ${scope} scope`));
      return;
    }
    next();
  };
}
