# Composio Configuration Guide

This guide configures the **platform** Composio project. It is separate from
customer accounts: customers connect their own Gmail/Slack/etc. through
Composio's hosted OAuth inside the Integration Center. The platform key never
acts as a customer account.

## 1. Create the Composio project key

1. Sign in at Composio and open your project.
2. Create an API key with permission to manage connected accounts (the link
   creation endpoint needs it; a read-only key shows "Authentication Failed"
   in step 3 below).
3. Enable managed auth for the toolkits you plan to offer (for example Gmail,
   Google Calendar, Slack). Composio's managed auth means no per-provider
   client ids are needed for those toolkits.

## 2. Save the key in Lumo (recommended)

1. Sign in as the Platform Owner.
2. Open **System Settings → Integrations → Composio**.
3. Paste the API key into **Composio API key**. Leave the base URL as
   `https://backend.composio.dev/api/v3.1` unless your project uses a
   different regional endpoint.
4. Click **Test connection**. Lumo calls `GET /toolkits?limit=1` with the key
   you typed. The result is honest:
   - Connected / Operational — the real request succeeded.
   - Authentication Failed — Composio rejected the key (401/403).
   - Service Unavailable — network or upstream failure.
5. Click **Save and verify**. The key is stored encrypted in Postgres
   (`platform_composio_settings.api_key_enc`), only a masked hint
   (`••••••••-key`) is ever shown again, and an audit entry is written.
   The status badge shows **Connected** only after a successful live probe;
   webhook-enabled projects show **Operational**.

Status meanings:

| Status | Meaning |
|---|---|
| Not configured | No key saved and no `COMPOSIO_API_KEY` in the environment |
| Configuration required | A key exists but a needed piece is missing (for example no verified probe yet) |
| Connected | A real probe succeeded; no webhook subscription yet |
| Authentication Failed | Composio rejected the key or it lacks permission |
| Service Unavailable | The probe could not reach Composio |
| Operational | Probe succeeded and a webhook subscription is active |

## 3. Environment fallback (optional)

For deployments that prefer environment-only configuration, set:

```
COMPOSIO_API_KEY=<project key>            # server-side only
COMPOSIO_BASE_URL=https://backend.composio.dev/api/v3.1
COMPOSIO_WEBHOOK_SECRET=<signing secret>  # only when webhooks are managed outside Lumo
```

A key saved in the owner console takes precedence over the environment.
Clearing the saved key in the console re-enables the environment fallback.

## 4. Webhooks (recommended)

Without webhooks, an expired customer connection is noticed at next use.
With webhooks, Lumo reacts immediately.

1. Expose Lumo over a public HTTPS URL (for example `https://app.example.com`).
2. In the owner console Composio card, set **Webhook URL** to
   `https://app.example.com/api/integrations/composio/webhook`.
3. Turn on **Create or update the Composio webhook subscription on save** and
   save. Lumo creates (or updates) the single project subscription for
   `connected_account.activated`, `connected_account.expired` and
   `trigger.disabled`, and stores its signing secret encrypted.
4. Deliveries are verified with HMAC-SHA256 over
   `{webhook-id}.{webhook-timestamp}.{rawBody}` plus a 10-minute replay
   window. Unsigned or stale deliveries are rejected with 401.

Handled events: expiry marks the customer connection `error` with a
"reconnect" message and an audit entry; activation re-verifies it. Trigger
events are acknowledged and logged only.

## 5. What customers do (no platform action needed)

Each workspace opens **Integration Center**, picks an application, chooses a
connection scope (Organization workspace, My organization member account, or
Personal account), and completes Composio's hosted OAuth with their own
Google/Microsoft/Slack account. Their connected-account reference is stored
against their workspace only. Multiple accounts per provider work where
Composio permits them.

## 6. Manual external configuration checklist

- [ ] Composio project API key created with connected-account permissions.
- [ ] Managed auth enabled for each toolkit you want to offer.
- [ ] Key saved and verified in the owner console (status Connected).
- [ ] Public HTTPS URL for Lumo, if webhooks should be enabled.
- [ ] Webhook subscription created from the console (status Operational).
- [ ] `APP_URL` set to the public base URL so OAuth callbacks resolve.
- [ ] One real customer Google account authorized for the acceptance test
      (see `COMPOSIO_TEST_REPORT.md`).
