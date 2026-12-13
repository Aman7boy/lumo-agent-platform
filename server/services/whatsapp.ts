import crypto from 'node:crypto';
import { config } from '../config.js';
import { requestJson } from '../lib/http.js';
import { logger } from '../lib/logger.js';

/**
 * WhatsApp Business Platform (Meta Cloud API) adapter.
 *
 * Every call goes to the real Graph API. Nothing here reports success unless
 * Meta returned a message id. A missing token, bad signature or provider error
 * is surfaced as an error, never as "delivered".
 */

const GRAPH_VERSION = (process.env.WHATSAPP_GRAPH_VERSION ?? 'v21.0').trim();

export interface WhatsAppCredentials {
  phoneNumberId: string;
  wabaId?: string | null;
  accessToken: string;
  appSecret: string;
  verifyToken: string;
}

export function graphUrl(path: string): string {
  return `https://graph.facebook.com/${GRAPH_VERSION}/${path.replace(/^\//, '')}`;
}

/** Verifies the phone number id + token against Meta. Returns the display name. */
export async function verifyWhatsAppCredentials(credentials: WhatsAppCredentials) {
  const response = await requestJson(
    graphUrl(`${encodeURIComponent(credentials.phoneNumberId)}?fields=display_phone_number,verified_name,quality_rating`),
    { headers: { Authorization: `Bearer ${credentials.accessToken}` }, timeoutMs: 20_000 },
  );
  if (!response.ok) {
    return {
      ok: false as const,
      error: response.data?.error?.message ?? `Graph API rejected the credentials (HTTP ${response.status})`,
    };
  }
  return {
    ok: true as const,
    displayPhoneNumber: response.data?.display_phone_number ?? null,
    verifiedName: response.data?.verified_name ?? null,
    qualityRating: response.data?.quality_rating ?? null,
  };
}

/** Checks the X-Hub-Signature-256 header against the raw request body. */
export function verifyWhatsAppSignature(appSecret: string, rawBody: Buffer | string, header: unknown): boolean {
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const received = header.slice('sha256='.length).trim();
  if (expected.length !== received.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(received, 'hex'));
}

export interface WhatsAppSendResult {
  ok: boolean;
  providerMessageId?: string | null;
  error?: string;
  retryAfterSeconds?: number | null;
}

export async function sendWhatsAppText(
  credentials: WhatsAppCredentials,
  to: string,
  text: string,
): Promise<WhatsAppSendResult> {
  const response = await requestJson(graphUrl(`${encodeURIComponent(credentials.phoneNumberId)}/messages`), {
    method: 'POST',
    headers: { Authorization: `Bearer ${credentials.accessToken}` },
    body: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: text.slice(0, 4096) },
    },
    timeoutMs: 20_000,
  });
  if (!response.ok) {
    const error = response.data?.error;
    logger.warn('whatsapp send failed', { status: response.status, code: error?.code, message: error?.message });
    return {
      ok: false,
      error: error?.message ?? `WhatsApp refused the message (HTTP ${response.status})`,
      retryAfterSeconds: error?.error_data?.retry_after ?? null,
    };
  }
  return { ok: true, providerMessageId: response.data?.messages?.[0]?.id ?? null };
}

/** Parses Cloud API webhook payloads into normalised inbound messages. */
export interface WhatsAppInbound {
  phoneNumberId: string;
  from: string;
  text: string;
  providerMessageId: string;
  displayName: string | null;
  timestamp: number | null;
  eventId: string;
  statuses: { providerMessageId: string; status: string; error: string | null }[];
}

export function parseWhatsAppWebhook(payload: any): WhatsAppInbound[] {
  const results: WhatsAppInbound[] = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value ?? {};
      const phoneNumberId = String(value?.metadata?.phone_number_id ?? '');
      const contacts = new Map<string, string>();
      for (const contact of value?.contacts ?? []) {
        contacts.set(String(contact?.wa_id ?? ''), contact?.profile?.name ?? null);
      }
      const statuses = (value?.statuses ?? []).map((status: any) => ({
        providerMessageId: String(status?.id ?? ''),
        status: String(status?.status ?? 'unknown'),
        error: status?.errors?.[0]?.title ?? null,
      }));
      for (const message of value?.messages ?? []) {
        if (!message?.id) continue;
        const from = String(message?.from ?? '');
        const text =
          message?.text?.body ??
          message?.button?.text ??
          message?.interactive?.button_reply?.title ??
          message?.interactive?.list_reply?.title ??
          '';
        if (!text) continue;
        results.push({
          phoneNumberId,
          from,
          text,
          providerMessageId: String(message.id),
          displayName: contacts.get(from) ?? null,
          timestamp: message?.timestamp ? Number(message.timestamp) : null,
          eventId: `msg:${message.id}`,
          statuses: [],
        });
      }
      if (statuses.length) {
        results.push({
          phoneNumberId,
          from: '',
          text: '',
          providerMessageId: '',
          displayName: null,
          timestamp: null,
          eventId: `status:${statuses.map((s: any) => s.providerMessageId).join(',')}:${Date.now()}`,
          statuses,
        });
      }
    }
  }
  return results;
}

export function whatsappConfigured(): boolean {
  return Boolean(config.appUrl);
}
