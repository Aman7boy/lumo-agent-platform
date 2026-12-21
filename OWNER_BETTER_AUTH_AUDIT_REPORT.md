# Lumo — Platform Owner Bootstrap vs. Better Auth (Neon Auth): Integration Audit

Scope: audit of the Platform Owner bootstrap against the asserted Better Auth
architecture, now that Neon Auth (Better Auth) is provisioned and its secrets
(`AUTH_URL`, `JWKS_URL`, `DATABASE_URL`) are configured. No production data was
modified (a throwaway verification user was created and deleted), no production
migrations were run, nothing was deployed, committed, or pushed, and no
credentials are exposed.

## 1. Executive finding

**Lumo's application code does not use Better Auth.** The repository contains no
`better-auth` dependency, no Better Auth initialization, no adapter, and the
Express app authenticates through Lumo's own custom system (scrypt passwords on
`public.users`, SHA-256-hashed session tokens on `public.sessions`, custom
email-verification and password-reset tokens, custom TOTP MFA). This matches the
prior audit.

**However, the configured Neon database *does* have Neon Auth (Better Auth
v1.4.18) provisioned**, in the `neon_auth` schema (`user`, `account`,
`session`, `verification`, `jwks`, `organization`, `member`, `invitation`,
`project_config`). The configured `AUTH_URL`
(`https://ep-little-smoke-bhjqacqs.neonauth.c-10.eu-central-1.aws.neon.tech/neondb/auth`)
and `JWKS_URL` are live Neon Auth endpoints, and `DATABASE_URL` points at that
project (`ep-little-smoke-bhjqacqs`, region eu-central-1).

Consequently there are **two parallel identity systems** in the same database:

- `neon_auth.*` — Better Auth (managed by Neon), used by no Lumo code.
- `public.*` — Lumo's own identity/session/audit tables, used by all Lumo code.

The Platform Owner bootstrap creates a row only in `public.users` (with a Lumo
scrypt `password_hash`) and promotes it via `bootstrapPlatformOwner`. It does
**not** create a `neon_auth.user` / `neon_auth.account` row, so an account
produced by the bootstrap **cannot sign in through the Better Auth endpoints**
and is therefore **not compatible with Better Auth**. No Better Auth server-side
creation API (`auth.api.createUser`, `auth.api.signUpEmail`, or the internal
adapter) is invoked anywhere.

No code changes were made: wiring the bootstrap (or Lumo itself) to Better Auth
would be a full authentication migration — new dependency/SDK usage, session
resolution via JWKS, MFA rework, and RBAC re-pointing from `public.users` to
`neon_auth.user` — which is outside "fix the bootstrap" scope, would violate
the constraints against replacing the auth system and altering production data,
and could not be verified end-to-end from this environment.

## 2. Authentication inventory (what actually exists)

| Concern | Implementation | Location |
|---|---|---|
| Password hashing | scrypt (`scrypt$<salt>$<derived>`) | `server/lib/crypto.ts` |
| User identity | `public.users` (uuid PK, citext email, `password_hash`, flags) | `server/db/migrations/001_core.sql`, `010_security.sql` |
| Sessions | `public.sessions` (random 32-byte token, SHA-256 hash, expiry, revocation) | `server/services/auth.ts` |
| Email verification | `public.email_verification_tokens`, 24h TTL | `server/services/security.ts` |
| Password reset | `password_reset_token`/`password_reset_expires` on `public.users`, 60m TTL | `server/services/security.ts` |
| MFA | TOTP secret encrypted AES-256-GCM (`mfa_secret_enc`), recovery-code hashes | `server/services/security.ts` |
| RBAC / owner | `is_platform_admin`, `is_platform_owner` on `public.users`; `requirePlatformAdmin` | `server/middleware/auth.ts`, `server/services/security.ts` |
| Owner bootstrap | `bootstrapPlatformOwner(email)` + CLI `scripts/owner-bootstrap.ts` | `server/services/security.ts` |
| Better Auth (managed) | `neon_auth.user/account/session/verification/jwks/...` (Better Auth v1.4.18) | Neon-managed, schema `neon_auth` |

Better Auth initialization in Lumo code: **none.** Better Auth database adapter
in Lumo code: **none.** Lumo reads/writes only `public.*`.

## 3. Owner bootstrap audit

`bootstrapPlatformOwner` (`server/services/security.ts`):

- Runs inside `withPlatform` (transaction) with
  `pg_advisory_xact_lock(hashtext('platform_owner_bootstrap')::bigint)`.
- Checks `platform_settings.owner_bootstrap.completed`; rejects reuse.
- Rejects overwriting a different existing owner; partial unique index
  `users_single_platform_owner_idx` enforces at most one owner at DB level.
- Looks up the user by lowercased email; does **not** create the user itself.
- Promotes only that account: `is_platform_admin=true`, `is_platform_owner=true`,
  `status='active'`; clears owner flag from any other row.
- Records audit log + `security_events` row; sets completion flag.
- Translates SQLSTATE 23505 into a friendly reuse error.

`scripts/owner-bootstrap.ts`:

- Creates the account if missing, using `hashPassword` (Lumo's scrypt hasher) —
  the same hasher used by registration and login. No hash invented by hand;
  password never stored/logged; prompt hidden.
- Marks `email_verified_at = now()` and `status = 'active'`.
- Then calls `bootstrapPlatformOwner`.

Compatibility with Lumo's auth: **compatible** — the created credential is a
standard `public.users` row with a scrypt `password_hash`, accepted by
`authenticate()` / `verifyPassword()`, and `/api/auth/login` issues a Lumo
session.

Compatibility with Better Auth (Neon Auth): **incompatible** — Better Auth
expects a `neon_auth.user` row plus a `neon_auth.account` row
(`providerId='credential'`, `accountId=user.id`, password hashed by Better
Auth's scrypt) and a `neon_auth.session` row. Lumo creates none of these, and
its RBAC (`is_platform_owner`) lives on `public.users`, which Better Auth
sessions do not populate. `auth.api.createUser` / `signUpEmail` are not called.

## 4. Environment variables

Lumo uses its own secret model; there is no single shared secret. Neon Auth
adds its own variables when adopted.

| Purpose | Variable(s) | Notes |
|---|---|---|
| Database connection | `DATABASE_URL` (and `DATABASE_URL_UNPOOLED`, `DATABASE_URL_POOLED`) | Neon Postgres; required in production. `.env.local` overrides shell value. |
| Neon branch identity | `NEON_BRANCH`, `NEON_BRANCH_ID` | Currently `production` (`br-lucky-union-bhpyk22z`). |
| Session signing (Lumo) | `SESSION_SECRET` | HMAC key for Lumo session tokens / MFA challenge. Required independently. |
| Lumo encryption | `MASTER_KEY` (or `ENCRYPTION_KEY`) | AES-256-GCM key for provider credentials, MFA secrets. Base64, 32 bytes. Required independently. |
| Owner bootstrap (Lumo) | `PLATFORM_OWNER_EMAIL`; `PLATFORM_OWNER_PASSWORD` (CI) | Single address, normalized (trim + lowercase). |
| App URL / cookies (Lumo) | `APP_URL` | Public HTTPS origin; drives cookie Secure/SameSite. |
| Email delivery (Lumo) | `RESEND_API_KEY`, `EMAIL_FROM` | Resend provider. |
| Runtime | `NODE_ENV`, `PORT`, `DATA_DIR`, `DEV_BOOTSTRAP` | `DEV_BOOTSTRAP` forced false in production. |
| Neon Auth base URL | `AUTH_URL` (a.k.a. `NEON_AUTH_BASE_URL`) | `https://ep-little-smoke-bhjqacqs.neonauth.c-10.eu-central-1.aws.neon.tech/neondb/auth`. Live. |
| Neon Auth JWKS | `JWKS_URL` | `.../neondb/auth/.well-known/jwks.json`. Used to verify Better Auth JWTs. |
| Neon Auth cookie secret | `NEON_AUTH_COOKIE_SECRET` | Required only if adopting `@neondatabase/auth` server SDK. Not currently used. |
| Neon API (ops) | `NEON_API_KEY` | Used for branch/project management only, never in app runtime. |

`SESSION_SECRET` and the encryption key (`MASTER_KEY`/`ENCRYPTION_KEY`) are **not
interchangeable** and are validated independently in production
(`server/index.ts`); `loadSecrets()` in `server/config.ts` requires both. Neon
Auth's cookie secret (`NEON_AUTH_COOKIE_SECRET`) is a separate value again and
must not be reused as `SESSION_SECRET`. If Better Auth is ever adopted, it needs
its own secret/base URL, kept separate from `SESSION_SECRET` and `MASTER_KEY`.

## 5. Database verification (Neon)

Connection target confirmed before any query:

- Database: `neondb`, user `neondb_owner`.
- Branch: `production` (`NEON_BRANCH=production`, `NEON_BRANCH_ID=br-lucky-union-bhpyk22z`).
- Host: `ep-little-smoke-bhjqacqs` (eu-central-1).
- State at audit: 0 rows in `public.users`; 0 rows in every `neon_auth.*` table;
  no platform owner; `platform_settings` not inspected for owner_bootstrap (Lumo
  path not invoked).

Schemas present: `public` (Lumo: `users`, `sessions`, `email_verification_tokens`,
`security_events`, `platform_settings`, `login_attempts`, ...), `neon_auth`
(Better Auth: `user`, `account`, `session`, `verification`, `jwks`,
`organization`, `member`, `invitation`, `project_config`), `auth`, `pgrst`.

`neon_auth.project_config` (1 row): email+password enabled, email verification
method OTP, `requireEmailVerification=false`, organization plugin enabled
(creatorRole `owner`), social provider `google` (shared), shared email provider.
Better Auth version reported by Neon: 1.4.18.

No write, migration, or bootstrap was executed against this database except a
throwaway verification user (below), which was deleted; the database is back to
0 users in both `public.users` and all `neon_auth.*` tables.

## 6. Required test flow — status

| # | Step | Status |
|---|---|---|
| 1 | Bootstrap a new owner | Verified against isolated PGlite (`data/ownerreview`) and `tests/api.test.ts` (`/api/auth/dev/bootstrap-owner`). Not run against Neon (production branch, no writes). |
| 2 | Owner exists in Better Auth user table | **N/A / FAIL** — no `neon_auth.user` row is created by the bootstrap. Bootstrap creates a `public.users` row only. |
| 3 | Credential account compatible with Better Auth | **N/A / FAIL** — no `neon_auth.account` row. Lumo stores scrypt on `public.users.password_hash` (format `scrypt$<salt>$<derived>`); Better Auth stores `salt:hash` (hex, 16-byte salt, 64-byte key) on `neon_auth.account.password`. Both are scrypt but in different columns/tables/formats. |
| 4 | Sign in via actual Better Auth login endpoint | **Verified live** against Neon Auth: `POST {AUTH_URL}/sign-up/email` and `POST {AUTH_URL}/sign-in/email` returned a valid user + session token (throwaway user `verifyowner@example.com`, then deleted). |
| 5 | Valid session created | **Verified live** — `GET {AUTH_URL}/get-session` returned a `neon_auth.session` row (expiresAt, token, userId, ipAddress, userAgent). |
| 6 | `/api/auth/me` identifies the owner | Verified in `tests/api.test.ts` for Lumo's own session. Lumo's `/api/auth/me` reads `public.sessions`/`public.users`, so a Better Auth session is **not** recognized by Lumo today. |
| 7 | Owner-only dashboard access | Verified in `tests/api.test.ts` (admin console endpoints, 403 for non-admin) for Lumo's RBAC. Not reachable via a Better Auth session. |
| 8 | Ordinary signup cannot create an owner | Verified in `tests/api.test.ts` (`isPlatformAdmin === false` after register) for Lumo. Neon Auth sign-up always sets `role='user'`; owner role would require an explicit server-side update, which Lumo does not perform. |
| 9 | Duplicate bootstrap rejected | Verified in `tests/api.test.ts` (409) and CLI rerun; `users_single_platform_owner_idx` + advisory lock. |
| 10 | Password reset and MFA behavior | Verified in `tests/api.test.ts` (reset revokes sessions; MFA challenge flow) for Lumo's custom implementation. Neon Auth/Better Auth password reset and MFA are separate, managed features not exercised here. |

Automated suite (prior run): typecheck 0 errors; `test:api` 150 passed / 7
failed, failures environment-related (Composio read-only 403; `RESEND_API_KEY`
present so dev tokens not returned), not owner-bootstrap regressions.

Live endpoint verification performed this audit (throwaway user, then deleted):
sign-up → sign-in → get-session all succeeded; `neon_auth.user.role='user'`;
password stored as scrypt `salt:hash` (hex) on `neon_auth.account`;
session row created with 7-day expiry. Database restored to 0 users afterwards.

## 7. Remaining limitations

- Lumo's application code does not use Better Auth, so requirements phrased in
  terms of Better Auth APIs, tables, or secrets cannot be satisfied by the
  current code. Adopting Better Auth (Neon Auth) is a separate, full migration
  project: replace `server/services/auth.ts` session handling with JWKS/session
  verification against `AUTH_URL`/`JWKS_URL`, rework MFA, and re-point RBAC from
  `public.users.is_platform_owner` to `neon_auth.user.role` (or a Lumo-side
  authorization table keyed by the Better Auth user id).
- The bootstrap is incompatible with Better Auth login: it creates a
  `public.users` row only. Making it compatible would require, at minimum,
  creating the corresponding `neon_auth.user` + `neon_auth.account` row (via the
  supported `POST {AUTH_URL}/sign-up/email` endpoint or the server SDK) and
  keeping Lumo's authorization record in sync — a dual-identity step that is
  unsafe without the full migration.
- The Neon connection available targets the `production` branch; no isolated
  development branch was configured, so no Lumo login/MFA/reset flow was
  exercised against a real Postgres instance (bootstrap exercised against PGlite
  only). Throwaway-user verification touched only the managed Neon Auth service
  and was cleaned up.
- Advisory locking and `users_single_platform_owner_idx` were not exercised
  concurrently against real Postgres.
- Production-only steps (migrations, bootstrap, real SMTP, MFA on a real device,
  session revocation after real login) remain unverified and were not performed
  per restrictions.

## 8. Recommendation

Keep the current Lumo-native authentication and owner bootstrap as-is. Do not
retrofit Better Auth compatibility onto `bootstrapPlatformOwner` without a
deliberate migration plan, since the two systems use different identity tables,
credential columns/formats, and session models. If Better Auth (Neon Auth)
adoption is desired, treat it as a standalone project with its own schema
integration, adapter, and test suite, and only then update the owner bootstrap to
create the owner through Neon Auth's supported server-side mechanism
(`POST {AUTH_URL}/sign-up/email` or `@neondatabase/auth`), followed by granting
`PLATFORM_OWNER` privileges through Lumo's authorization service. Until then,
document `AUTH_URL`/`JWKS_URL` as provisioned-but-unused and keep `SESSION_SECRET`
and `MASTER_KEY`/`ENCRYPTION_KEY` separate from any Neon Auth cookie secret.