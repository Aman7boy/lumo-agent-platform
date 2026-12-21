/** Workspace identity: the one value an outside provider may see. */

export type WorkspaceType = 'individual' | 'business' | 'agency';

export const WORKSPACE_TYPES: WorkspaceType[] = ['individual', 'business', 'agency'];

/** The public form never carries this value; only the gateway uses it. */
export function workspaceIntegrationIdentity(orgId: string): string {
  return `workspace_${orgId.replace(/-/g, '')}`;
}

/** Prisma/target model of a workspace (organization). */
export interface Workspace {
  id: string;
  name: string;
  slug: string;
  type: WorkspaceType;
  ownerUserId: string;
  parentWorkspaceId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}
