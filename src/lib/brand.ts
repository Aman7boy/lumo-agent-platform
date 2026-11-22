import { useAuth } from './auth';
import { BRAND, brandName, documentTitle } from '../../shared/brand';

export { BRAND, brandName, documentTitle };

/**
 * The platform brand name as rendered by application chrome.
 *
 * Authored copy uses this hook so every surface (landing page, sidebar, auth
 * screens, dashboard, admin console) resolves the same value from the same
 * place. The value comes from platform settings only — never from the current
 * workspace, company or agent.
 */
export function useBrandName(): string {
  const { me } = useAuth();
  return brandName(me?.platform?.name);
}
