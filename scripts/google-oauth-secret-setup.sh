#!/usr/bin/env bash
# Save the Google OAuth platform configuration without echoing secrets.
# Values are typed at hidden prompts. Nothing is written to shell history.
set -euo pipefail

BASE="${LUMO_API_URL:-http://localhost:4000}"
COOKIE_JAR="$(mktemp)"
trap 'rm -f "$COOKIE_JAR"' EXIT

echo "Lumo Google OAuth setup (secret input is hidden)"
echo
read -r -p "Lumo platform-owner email: " LUMO_EMAIL
read -r -s -p "Lumo password (hidden): " LUMO_PASSWORD
echo
read -r -p "Google Client ID: " GOOGLE_CLIENT_ID
read -r -s -p "Google Client Secret (hidden): " GOOGLE_CLIENT_SECRET
echo
read -r -p "Redirect URI [https://agents.creovatehq.com/api/integrations/oauth/callback]: " GOOGLE_REDIRECT_URI
GOOGLE_REDIRECT_URI="${GOOGLE_REDIRECT_URI:-https://agents.creovatehq.com/api/integrations/oauth/callback}"
echo

LOGIN_BODY="$(
  LUMO_EMAIL="$LUMO_EMAIL" LUMO_PASSWORD="$LUMO_PASSWORD" node -e \
    'process.stdout.write(JSON.stringify({ email: process.env.LUMO_EMAIL, password: process.env.LUMO_PASSWORD }))'
)"
unset LUMO_PASSWORD

LOGIN_RESPONSE="$(
  printf '%s' "$LOGIN_BODY" | curl -sS -c "$COOKIE_JAR" -H 'content-type: application/json' --data-binary @- "$BASE/api/auth/login"
)"
unset LOGIN_BODY

if ! CSRF_TOKEN="$(
  printf '%s' "$LOGIN_RESPONSE" | node -e '
    let d = "";
    process.stdin.on("data", (c) => (d += c)).on("end", () => {
      let j;
      try { j = JSON.parse(d); } catch { console.error("Login returned an unexpected response"); process.exit(1); }
      if (j.mfaRequired) { console.error("MFA_REQUIRED"); process.exit(2); }
      if (!j.csrfToken) { console.error("Login failed: " + (j?.error?.message ?? j?.message ?? "check email and password")); process.exit(1); }
      process.stdout.write(j.csrfToken);
    });'
)"; then
  echo "Could not sign in. No configuration was saved." >&2
  exit 1
fi

CONFIG_BODY="$(
  GOOGLE_CLIENT_ID="$GOOGLE_CLIENT_ID" GOOGLE_CLIENT_SECRET="$GOOGLE_CLIENT_SECRET" GOOGLE_REDIRECT_URI="$GOOGLE_REDIRECT_URI" node -e \
    'const e = process.env; process.stdout.write(JSON.stringify({ clientId: e.GOOGLE_CLIENT_ID, clientSecret: e.GOOGLE_CLIENT_SECRET, redirectUri: e.GOOGLE_REDIRECT_URI, sheetsApiEnabled: true, driveApiEnabled: true }))'
)"
unset GOOGLE_CLIENT_SECRET

SAVE_RESPONSE="$(
  printf '%s' "$CONFIG_BODY" | curl -sS -b "$COOKIE_JAR" -X PUT \
    -H 'content-type: application/json' -H "x-csrf-token: $CSRF_TOKEN" \
    --data-binary @- "$BASE/api/admin/google-workspace/config"
)"
unset CONFIG_BODY

printf '%s' "$SAVE_RESPONSE" | node -e '
  let d = "";
  process.stdin.on("data", (c) => (d += c)).on("end", () => {
    let j;
    try { j = JSON.parse(d); } catch { console.error("Save returned an unexpected response"); process.exit(1); }
    if (j.error) { console.error("Save failed: " + (j.error.message ?? JSON.stringify(j.error))); process.exit(1); }
    console.log("Configuration saved.");
    console.log("Status: " + j.config.status);
    console.log("Client ID: " + (j.config.clientId ?? "(not set)"));
    console.log("Client secret: " + (j.config.clientSecretHint ?? j.config.clientSecretMasked ?? "(hidden)"));
    console.log("Redirect URI: " + (j.config.redirectUri ?? "(default)"));
    console.log("Sheets API: " + (j.config.sheetsApiEnabled ? "enabled" : "disabled"));
    console.log("Drive API: " + (j.config.driveApiEnabled ? "enabled" : "disabled"));
    console.log("Scopes: " + ((j.config.scopes ?? j.config.effectiveScopes ?? []).join(" ") || "(default)"));
    const issues = j.validationIssues ?? [];
    console.log("Validation issues: " + (issues.length ? issues.map((i) => i.message ?? i.label ?? String(i)).join("; ") : "none"));
  });'

echo
echo "Testing configuration..."
TEST_RESPONSE="$(
  printf '{}' | curl -sS -b "$COOKIE_JAR" -X POST \
    -H 'content-type: application/json' -H "x-csrf-token: $CSRF_TOKEN" \
    --data-binary @- "$BASE/api/admin/google-workspace/config/test"
)"
printf '%s' "$TEST_RESPONSE" | node -e '
  let d = "";
  process.stdin.on("data", (c) => (d += c)).on("end", () => {
    let j;
    try { j = JSON.parse(d); } catch { console.error("Test returned an unexpected response"); process.exit(1); }
    console.log("Test result: " + (j.ok ? "OK" : "FAILED"));
    if (!j.ok) console.log("Details: " + JSON.stringify(j.error ?? j.details ?? j));
    else if (Array.isArray(j.checks)) {
      for (const c of j.checks) console.log("  - " + (c.label ?? c.name) + ": " + (c.ok ? "ok" : "failed"));
    }
  });'

unset LUMO_PASSWORD GOOGLE_CLIENT_SECRET CSRF_TOKEN
echo
echo "Done. Refresh Integrations -> Google Workspace to see the status."
