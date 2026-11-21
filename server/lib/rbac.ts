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
  'tool.read',
  'tool.write',
  'tool.approve',
  'integration.read',
  'integration.write',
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
  'tool.read',
  'integration.read',
  'conversation.read',
  'workflow.read',
  'deployment.read',
  'apikey.read',
  'webhook.read',
  'usage.read',
];

const MEMBER: Permission[] = [
  ...READ_ONLY,
  'agent.run',
  'agent.write',
  'conversation.write',
  'knowledge.write',
  'workflow.run',
];

const AGENT_MANAGER: Permission[] = [
  ...MEMBER,
  'agent.delete',
  'knowledge.delete',
  'tool.write',
  'tool.approve',
  'integration.write',
  'workflow.write',
  'deployment.write',
  'apikey.write',
  'webhook.write',
  'voice.write',
  'conversation.delete',
];

const ADMIN: Permission[] = [
  ...AGENT_MANAGER,
  'org.update',
  'member.invite',
  'member.update',
  'member.remove',
  'billing.manage',
  'provider.write',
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

export function assertPermission(role: OrgRole | null, permission: Permission): void {
  if (!hasPermission(role, permission)) {
    throw ApiError.forbidden(`Your role does not allow ${permission.replace('.', ' ')}`);
  }
}

export const ROLE_LABELS: Record<OrgRole, string> = {
  owner: 'Owner',
  admin: 'Administrator',
  agent_manager: 'Agent manager',
  member: 'Member',
  viewer: 'Read-only viewer',
};
