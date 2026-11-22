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
    // Honest: no key set, do not fail the operation
    return { status: 'skipped', reason: 'email provider not configured' };
  }

  if (!apiKey) {
    return { status: 'error', reason: 'RESEND_API_KEY not set' };
  }

  try {
    const result = await resend!.emails.send({
      from: `no-reply@${BRAND.domain}`,
      to,
      subject,
      html,
    });
    return { status: 'sent', data: result };
  } catch (err: any) {
    return { status: 'error', reason: err.message };
  }
}

export function getProviderStatus() {
  return { configured, hasKey: !!apiKey };
}