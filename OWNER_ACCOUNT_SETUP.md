# Platform Owner Account Setup (Production)

This guide explains how to create and verify the real production Platform Owner
account for Lumo. It uses the existing user identity and authentication system;
no demo accounts or hardcoded credentials are involved.

## 1. Required production environment variables

Set these in the production environment (never commit them):

- `DATABASE_URL` — managed PostgreSQL connection string (SSL required).
- `PLATFORM_OWNER_EMAIL` — the single email address that will own the platform.
- `APP_URL` — public HTTPS origin of the app (e.g. `https://app.example.com`).
- `SESSION_SECRET` (or `MASTER_KEY` / `ENCRYPTION_KEY`) — session signing + encryption key.
- `RESEND_API_KEY` — email provider key (must start with `re_`).
- `EMAIL_FROM` — verified sender address used in outbound mail.
- `NODE_ENV=production`

The server fails securely on startup if `DATABASE_URL`, a session/encryption
secret, `APP_URL` (HTTPS), or `PLATFORM_OWNER_EMAIL` is missing.

## 2. Connect the managed PostgreSQL database

Point `DATABASE_URL` at the managed Postgres instance. Ensure the application
role has the privileges expected by migrations. Verify connectivity with
`SELECT 1` before proceeding.

## 3. Run migrations safely (staging first)

```
NODE_ENV=production npm run migrate
```

Always run migrations in staging against a copy of production data first. Back
up the database before running in production. Migrations are idempotent and
tracked in `schema_migrations`.

## 4. Execute the owner bootstrap

The account is created with a password you provide; no default password exists.

Interactive (email and password are prompted; the password is never echoed or
logged):

```
npm run owner:bootstrap
```

With the email already known:

```
npm run owner:bootstrap -- owner@example.com
```

Options:

- `--name "Full Name"` — display name for a new account.
- `--reset-password` — allow replacing the stored password of an existing
  account. Without it, an existing password is never changed.
- `--replace-owner` — move ownership from the current owner to the given
  address. The command asks you to type the current owner email first. The old
  account loses ownership; its platform administrator flag is kept.
- `--yes` — skip the confirmation prompt (for automation only).

The password must be at least 12 characters. For CI/automation, set
`PLATFORM_OWNER_PASSWORD`; the value is never printed. The script does not
accept the password as a command-line argument, because process arguments are
visible to other users on the host.

The command:
1. Creates the account if it does not exist (marked email-verified because the
   operator controls the address).
2. Promotes exactly that account to `is_platform_admin = true`,
   `is_platform_owner = true` inside a transaction with an advisory lock.
3. Records an audit event and a security event.
4. Marks bootstrap as completed in `platform_settings` (`owner_bootstrap`).
5. Is safe to rerun: a second run for the same address reports "already the
   platform owner" and changes nothing. No duplicate account is created.

## 5. Initial password setup

The password is hashed with the existing secure password hasher (scrypt) and
stored only as a hash. Plaintext is never stored or printed. The script reads
the hash back and verifies it before reporting success.

To change an existing owner password, run the bootstrap with `--reset-password`.
It asks for confirmation first, unless `--yes` is given. To change it later in
the product, use the in-app "change password" flow or the password-reset flow.

## 6. Verify the email

Bootstrap marks the owner email as verified. For accounts created through
normal registration, complete verification via the link sent to the inbox (or
`POST /api/auth/verify-email` with the token). Unverified owners cannot bypass
email verification when `requireEmailVerification` is enabled in platform
settings.

## 7. Enroll MFA

Sign in and enroll TOTP via `POST /api/auth/mfa/setup` then
`POST /api/auth/mfa/enable`. Save the recovery codes. MFA is enforced on
sensitive owner operations.

## 8. Sign in to the production dashboard

Use `POST /api/auth/login` with email and password. If MFA is enabled, complete
the challenge via `POST /api/auth/mfa/challenge`. The session cookie is
HTTP-only, Secure, SameSite=Lax, with CSRF protection. The frontend reads the
role from the authenticated `/api/auth/me` response, never from client storage.

In the browser, sign in at `/login` and open `/app/admin`. A platform
administrator can open the owner console before creating any workspace; the
workspace onboarding gate does not block `/app/admin`.

## 9. Confirm the owner role in the database

```
SELECT id, email, is_platform_admin, is_platform_owner, email_verified_at, mfa_enabled, status
FROM users WHERE lower(email) = lower('owner@example.com');
```

Expect `is_platform_admin = true`, `is_platform_owner = true`, `status = 'active'`.

Also confirm bootstrap completion:

```
SELECT value FROM platform_settings WHERE key = 'owner_bootstrap';
```

## 10. Disable the bootstrap procedure afterward

After completion, `platform_settings.owner_bootstrap.completed` is `true`. A
rerun for the same address is a no-op and reports "already the platform owner".
A run for a different address is refused unless `--replace-owner` is given, and
then only after you type the current owner email. The unique partial index
`users_single_platform_owner_idx` guarantees at most one owner at the database
level. To transfer ownership, perform a manual, audited database operation.

On startup the API calls the same bootstrap for `PLATFORM_OWNER_EMAIL`. That
call is idempotent and never changes a password.

## Notes

- Public registration creates only ordinary accounts and never grants platform
  privileges, even if the email matches `PLATFORM_OWNER_EMAIL`.
- Forged role fields, headers (`x-org-id`), URLs, or browser state cannot grant
  owner privileges.
- Production login was not executed from this environment; classify any
  production-only verification steps as NOT TESTED if not performed against the
  real production database.
