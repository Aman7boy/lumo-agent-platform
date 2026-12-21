import { Resend } from 'resend';
import { BRAND } from '../../shared/brand.js';

let resend: Resend | null = null;
let configured = false;

let apiKey: string | undefined;

try {
  apiKey = process.env.RESEND_API_KEY;
  if (apiKey && apiKey.startsWith('re_')) {
    resend = new Resend(apiKey);
    configured = true;
  }
} catch {
  // Resend SDK not available or key invalid; keep disabled
}

export { configured, apiKey };

export async function sendEmail({
  to,
  subject,
  html,
}: {
  to: string;
  subject: string;
  html: string;
}) {
  if (!configured) {
    // Try a platform-level provider configured in the owner console.
    try {
      const { tryResolveRuntimeProvider } = await import('../services/configuration.js');
      const { sendConfiguredEmail } = await import('../services/configuration-adapters.js');
      const runtime = await tryResolveRuntimeProvider(null, 'email');
      if (runtime) return sendConfiguredEmail(runtime, { to, subject, html });
    } catch {
      /* fall through to honest skipped status */
    }
    // Honest: no key set, do not fail the operation
    return { status: 'skipped', reason: 'email provider not configured' };
  }

  if (!apiKey) {
    return { status: 'error', reason: 'RESEND_API_KEY not set' };
  }

  try {
    // The Resend SDK reports API failures in `error` and does not throw, so a
    // rejected send must be reported as an error, not as sent.
    const { data, error } = await resend!.emails.send({
      from: `no-reply@${BRAND.domain}`,
      to,
      subject,
      html,
    });
    if (error) return { status: 'error', reason: error.message };
    return { status: 'sent', data };
  } catch (err: any) {
    return { status: 'error', reason: err.message };
  }
}

/** Sends with the server environment provider (kept for account recovery flows). */
export async function sendEmailForOrg(
  orgId: string,
  message: { to: string; subject: string; html: string },
): Promise<{ status: string; reason?: string; data?: unknown }> {
  try {
    const { tryResolveRuntimeProvider } = await import('../services/configuration.js');
    const { sendConfiguredEmail } = await import('../services/configuration-adapters.js');
    const runtime = await tryResolveRuntimeProvider(orgId, 'email');
    if (runtime) {
      const result = await sendConfiguredEmail(runtime, message);
      if (result.status === 'sent') return result;
      // Fall back to the environment provider only when it is configured.
      if (!configured) return { status: 'error', reason: result.reason ?? 'Email provider rejected the message' };
    }
  } catch {
    /* fall through to env provider */
  }
  return sendEmail(message);
}

export async function emailConfiguredForOrg(orgId: string): Promise<boolean> {
  if (configured) return true;
  try {
    const { tryResolveRuntimeProvider } = await import('../services/configuration.js');
    return Boolean(await tryResolveRuntimeProvider(orgId, 'email'));
  } catch {
    return false;
  }
}

export function getProviderStatus() {
  return { configured, hasKey: !!apiKey };
}