# Platform Owner Bootstrap — Production Readiness Report

Scope: review of the production Platform Owner bootstrap process for Lumo.
No production data was modified, no production migrations were run, and no
production bootstrap was executed. Code-level and local (PGlite) verification
only.

## Summary

- Typecheck: `tsc` (server + client) — 0 errors.
- API test suite: 150 passed / 7 failed. The 7 failures are environment-related
  (Composio read-only key returning 403; `RESEND_API_KEY` present in `.env.local`
  so email dev-tokens are not returned) and are not regressions in the owner
  bootstrap path.
- OCR test suite: not re-run in this review (unchanged).
- Owner bootstrap CLI exercised end-to-end against an isolated PGlite database:
  account creation, promotion, audit/security events, completion flag, and
  reuse-rejection all succeeded.
- Hardening applied during review:
  - `config.devBootstrap` is now unconditionally `false` in production, even if
    `DEV_BOOTSTRAP` is set.
  - Production env validation now requires `SESSION_SECRET` and
    `MASTER_KEY`/`ENCRYPTION_KEY` independently (previously a single
    combined check).

## Checklist

### Verified automatically (code + local PGlite)

1. Bootstrap command uses `DATABASE_URL` — `scripts/owner-bootstrap.ts` calls
   `initDb()`, which selects the `pg` driver when `DATABASE_URL` is set.
2. Bootstrap command and app share DB config — both use `server/db/index.ts`
   (`initDb`/`config.databaseUrl`).
3. `PLATFORM_OWNER_EMAIL` normalized consistently — trimmed + lowercased in
   `config.platformOwnerEmail` and in `bootstrapPlatformOwner`; dev endpoint
   compares lowercased email.
4. Owner email marked verified before access — CLI inserts with
   `email_verified_at = now()`; bootstrap does not clear it.
5. Initial password never logged/stored in plaintext — hashed with scrypt
   (`hashPassword`); hidden prompt (`readHidden`) echoes nothing; logs contain
   only the email. Confirmed in CLI output.
6. `SESSION_SECRET` and `ENCRYPTION_KEY`/`MASTER_KEY` independently required —
   `loadSecrets` requires both; dev generates separate random bytes (32 + 48).
7. `MASTER_KEY` fallback (`MASTER_KEY ?? ENCRYPTION_KEY`) documented in
   `OWNER_ACCOUNT_SETUP.md` and `.env.production.example`; session secret is a
   separate value, so no unintended key reuse.
10. Bootstrap cannot be repeated — `platform_settings.owner_bootstrap.completed`
    is checked inside the transaction; rerun rejected with
    "Platform owner bootstrap has already been completed and cannot be reused"
    (verified by CLI rerun).
11. Owner receives correct permissions — DB row shows `is_platform_admin=true`,
    `is_platform_owner=true`, `status=active`, `email_verified_at` set.
    Demotion blocked: `setUserPlatformAdmin` throws for the owner account.
13. MFA enrollment, password reset, session revocation, `/api/auth/me` —
    exercised in `tests/api.test.ts` (security section) against PGlite;
    password reset revokes sessions; `/me` returns role + permissions.
14. Dev-only bootstrap endpoint inaccessible in production — `devBootstrap` is
    `false` in production and the route is not registered; verified by config
    load under `NODE_ENV=production`.
15. No demo account or hardcoded credentials — grep found none in server code;
    only test-file literals (`supersecret1`); no `seed.ts` present.

### Verified against staging PostgreSQL

- None. No staging PostgreSQL instance was available in this environment.

### Verified against production PostgreSQL

- None. Production access and production migrations were intentionally not
  performed per instructions.

### Not tested

8. Advisory locking under concurrency — `pg_advisory_xact_lock` is used, but
   concurrent bootstrap attempts were not exercised; real PostgreSQL advisory
   lock behavior not verified here.
9. Unique constraint enforcement (`users_single_platform_owner_idx`) — schema
   creates the partial unique index, but a duplicate-owner insert was not
   attempted against PostgreSQL.
12. Owner login through the production login flow — not executed. The login
   endpoint and MFA challenge flow are covered for a non-owner account in dev
   tests, but an actual owner sign-in (with MFA enrolled) was not performed
   against production.
13. MFA/password-reset/session-revocation for the *owner* account specifically
   against production — only exercised for a test account in dev.
   Production-only steps (real SMTP delivery, MFA enrollment on a real device,
   session revocation after real login) remain unverified.

## Production-only steps (NOT TESTED)

- Running `npm run migrate` against the production database.
- Executing `npm run owner:bootstrap` against production.
- Real owner login + MFA enrollment + password reset + session revocation.
- Email delivery via the configured provider.
- Concurrent bootstrap / unique-constraint enforcement on PostgreSQL.

## Artifacts

- `OWNER_ACCOUNT_SETUP.md` — operator runbook.
- `scripts/owner-bootstrap.ts` — one-time CLI bootstrap.
- `server/services/security.ts` — `bootstrapPlatformOwner`.
- `server/routes/auth.ts` — dev-only `/api/auth/dev/bootstrap-owner`.
- `server/config.ts`, `server/index.ts` — env validation and `devBootstrap`.