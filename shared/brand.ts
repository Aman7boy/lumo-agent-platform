/**
 * The single source of truth for the platform's brand identity.
 *
 * IMPORTANT: this is the *platform* brand. It is fixed product identity and is
 * never derived from customer data. Workspace names, company names and agent
 * names are owned by each customer and must never flow into these values.
 *
 * Both the React client and the Express API import this module so the product
 * is named identically everywhere.
 */
export const BRAND = {
  /** Official product name. Never generate, abbreviate or replace this. */
  name: 'Lumo',
  /** The glyph used as the brand mark in the logo and favicon. */
  mark: '~',
  tagline: 'One Platform. Unlimited AI Agents.',
  description:
    'Build, connect, and deploy intelligent AI agents for your personal life and business. Bring your own AI provider, voice provider and tools.',
  /** Root domain used for transactional email senders. */
  domain: 'lumo.app',
  themeColor: '#080B09',
} as const;

/**
 * Resolve the platform brand name.
 *
 * The only accepted override is the platform owner's own branding setting
 * (`platform_settings.general.platformName`), which may be edited from the
 * platform admin console by a platform administrator. Anything empty, blank or
 * shorter than two characters falls back to the official name, so a cleared
 * setting can never wipe out the brand.
 *
 * Do not pass a workspace, company or agent name here.
 */
export function brandName(platformNameOverride?: string | null): string {
  const candidate = typeof platformNameOverride === 'string' ? platformNameOverride.trim() : '';
  return candidate.length >= 2 ? candidate : BRAND.name;
}

const PAGE_LABELS: { pattern: RegExp; label: string }[] = [
  { pattern: /^\/login\b/, label: 'Sign in' },
  { pattern: /^\/register\b/, label: 'Create your workspace' },
  { pattern: /^\/onboarding\b/, label: 'Create a workspace' },
  { pattern: /^\/invite\b/, label: 'Workspace invitation' },
  { pattern: /^\/app\/admin\b/, label: 'Admin console' },
  { pattern: /^\/app\/agents\/new\b/, label: 'New agent' },
  { pattern: /^\/app\/agents\b/, label: 'Agents' },
  { pattern: /^\/app\/conversations\b/, label: 'Conversations' },
  { pattern: /^\/app\/knowledge\b/, label: 'Knowledge base' },
  { pattern: /^\/app\/providers\b/, label: 'AI providers' },
  { pattern: /^\/app\/voice\b/, label: 'Voice' },
  { pattern: /^\/app\/tools\b/, label: 'Tools' },
  { pattern: /^\/app\/integrations\b/, label: 'Integrations' },
  { pattern: /^\/app\/automations\b/, label: 'Automations' },
  { pattern: /^\/app\/deployments\b/, label: 'Deployments & API' },
  { pattern: /^\/app\/usage\b/, label: 'Usage & analytics' },
  { pattern: /^\/app\/team\b/, label: 'Team & members' },
  { pattern: /^\/app\/billing\b/, label: 'Billing & plan' },
  { pattern: /^\/app\/settings\b/, label: 'Settings' },
  { pattern: /^\/app\b/, label: 'Dashboard' },
  { pattern: /^\/(chat|embed)\b/, label: 'Chat' },
];

/** Browser tab title for a route, always anchored to the platform brand. */
export function documentTitle(pathname: string, name: string = BRAND.name): string {
  const page = PAGE_LABELS.find((entry) => entry.pattern.test(pathname));
  return page ? `${page.label} · ${name}` : `${name} — ${BRAND.tagline}`;
}
