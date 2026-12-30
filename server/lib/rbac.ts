import type { OrgRole } from '../types.js';
import { ApiError } from './errors.js';

export const PERMISSIONS = [
  'org.read',
  'org.update',
  'org.delete',
  'member.read',
  'member.invite',
  'member.update',
  'member.remove',
  'billing.read',
  'billing.manage',
  'provider.read',
  'provider.write',
  'voice.read',
  'voice.write',
  'agent.read',
  'agent.write',
  'agent.delete',
  'agent.run',
  'knowledge.read',
  'knowledge.write',
  'knowledge.delete',
  'document.read',
  'document.write',
  'document.delete',
  'tool.read',
  'tool.write',
  'tool.approve',
  'integration.read',
  'integration.write',
  'integration.connect',
  'integration.self_connect',
  'integration.disconnect',
  'agent.tool_permissions',
  'agent.integration_permissions',
  'conversation.read',
  'conversation.write',
  'conversation.delete',
  'workflow.read',
  'workflow.write',
  'workflow.run',
  'deployment.read',
  'deployment.write',
  'apikey.read',
  'apikey.write',
  'webhook.read',
  'webhook.write',
  'application.read',
  'application.write',
  'usage.read',
  'audit.read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const READ_ONLY: Permission[] = [
  'org.read',
  'member.read',
  'billing.read',
  'provider.read',
  'voice.read',
  'agent.read',
  'knowledge.read',
  'document.read',
  'tool.read',
  'integration.read',
  'conversation.read',
  'workflow.read',
  'deployment.read',
  'apikey.read',
  'webhook.read',
  'application.read',
  'usage.read',
];

const MEMBER: Permission[] = [
  ...READ_ONLY,
  'agent.run',
  'agent.write',
  'conversation.write',
  'knowledge.write',
  'document.write',
  'workflow.run',
  // Any active member can authorize their own account. Shared workspace
  // connections still need `integration.connect` (owner/admin).
  'integration.self_connect',
];

const AGENT_MANAGER: Permission[] = [
  ...MEMBER,
  'agent.delete',
  'knowledge.delete',
  'document.delete',
  'tool.write',
  'tool.approve',
  'integration.write',
  'agent.tool_permissions',
  'agent.integration_permissions',
  'workflow.write',
  'deployment.write',
  'apikey.write',
  'webhook.write',
  'voice.write',
  'conversation.delete',
];

const ADMIN: Permission[] = [
  ...AGENT_MANAGER,
  'integration.connect',
  'integration.disconnect',
  'org.update',
  'member.invite',
  'member.update',
  'member.remove',
  'billing.manage',
  'provider.write',
  'application.write',
  'audit.read',
];

const MATRIX: Record<OrgRole, Permission[]> = {
  owner: [...PERMISSIONS],
  admin: ADMIN,
  agent_manager: AGENT_MANAGER,
  member: MEMBER,
  viewer: READ_ONLY,
};

export function permissionsFor(role: OrgRole | null): Permission[] {
  if (!role) return [];
  return MATRIX[role] ?? [];
}

export function hasPermission(role: OrgRole | null, permission: Permission): boolean {
  return permissionsFor(role).includes(permission);
}

/** OWNER and ADMIN only: starting or ending a shared workspace authorization. */
export function canAuthorizeConnection(role: OrgRole | null): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * A user-scoped connection (`personal` / `org_member`) needs only the
 * self-connect permission that every non-viewer member has. A shared
 * `org_workspace` connection still needs `integration.connect`.
 */
export function assertConnectScopeAllowed(role: OrgRole | null, scope: 'personal' | 'org_member' | 'org_workspace'): void {
  if (scope === 'personal' || scope === 'org_member') {
    assertPermission(role, 'integration.self_connect');
    return;
  }
  assertPermission(role, 'integration.connect');
}

/**
 * Checks a single connection-management action (test, disconnect).
 * User-scoped connections can only be managed by their owner. Shared
 * connections need the normal workspace permission.
 */
export function assertConnectionManageAllowed(
  role: OrgRole | null,
  userId: string,
  access: { createdBy: string | null; connectionScope: string },
  sharedPermission: Permission,
): void {
  if (access.connectionScope === 'personal' || access.connectionScope === 'org_member') {
    if (access.createdBy !== userId) {
      throw ApiError.forbidden('This account belongs to another user.', 'connection_user_mismatch');
    }
    assertPermission(role, 'integration.self_connect');
    return;
  }
  assertPermission(role, sharedPermission);
}

export function assertPermission(role: OrgRole | null, permission: Permission): void {
  if (!hasPermission(role, permission)) {
    const reason = role
      ? `permission_denied_${permission.replace('.', '_')}`
      : 'permission_denied_no_workspace';
    throw ApiError.forbidden(
      role
        ? `Your role (${role.replaceAll('_', ' ')}) does not allow ${permission.replace('.', ' ')}. Ask a workspace owner or admin to change your role.`
        : `No workspace is selected, so this action is not allowed. Select a workspace and try again.`,
      reason,
    );
  }
}

export const ROLE_LABELS: Record<OrgRole, string> = {
  owner: 'Owner',
  admin: 'Administrator',
  agent_manager: 'Agent manager',
  member: 'Member',
  viewer: 'Read-only viewer',
};
