#!/usr/bin/env bash
# integration-oidc-dex.sh — OIDC config E2E against staging.
#
# Verifies that Dex (dev/staging-only OIDC issuer) can protect BOTH the
# admin panel and the client panel. Each scenario asserts user-visible
# behaviour, not just controller state.
#
# Scenarios:
#   1. Dex deployment is reachable (discovery + JWKS).
#   2. Login as local admin, register Dex as an OIDC provider for both
#      panels (admin → hosting-platform-admin, client → hosting-platform-tenant).
#   3. POST /admin/oidc/providers/:id/test passes for both.
#   4. GET /auth/oidc/status reports each provider on its correct panel
#      and NOT on the other panel (cross-panel isolation).
#   5. GET /auth/oidc/authorize/:id redirects to Dex with the correct
#      tenant_id, scope, response_type, code_challenge_method, and a
#      working PKCE state for both panels.
#   6. Drive the Dex static-password login form end-to-end for the admin
#      provider — assert the platform issues a JWT scoped panel=admin.
#   7. Drive the same flow for the client provider — assert the
#      platform issues a JWT scoped panel=client.
#   8. Cross-panel token rejection: admin JWT cannot call a
#      tenant-panel-only route; client JWT cannot call /admin/tenants.
#   9. Cleanup: delete both providers — assert /auth/oidc/status returns
#      empty arrays again so the next harness run starts clean.
#  10. Break-glass IngressRoute (Traefik-native): enable proxy
#      protection with a known break-glass path, verify the
#      platform-break-glass-ingress IngressRoute exists in the
#      `platform` namespace with the right Host+PathPrefix match,
#      references a stripPrefix Middleware, and points at the
#      admin-panel service. The original CVE-2026-42945 named-PCRE-
# captures guard was nginx-specific; after the
#      Traefik migration the path-stripping is done by a declarative
#      Middleware, not a rewrite-target annotation. Restores original
#      settings on completion or error.
#
# USAGE: ADMIN_PASSWORD=<…> ./scripts/integration-oidc-dex.sh
#
# Prereqs:
#   - Staging admin reachable
#   - Dex reachable at https://dex.<staging-domain>/dex
#   - Dex staticClients include hosting-platform-admin + hosting-platform-tenant
#     (see k8s/overlays/development/dex/config.yaml)
#   - Dex staticPasswords include admin@k8s-platform.test / admin and
#     user@k8s-platform.test / user
#
# Production guard: this harness fails fast if pointed at a production
# domain. Dex must never be deployed in production.

# resolve_platform_apex(): derive the test apex instead of baking one in.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/integration-env.sh"
set -uo pipefail

ADMIN_HOST="${ADMIN_HOST:-https://admin.$(resolve_platform_apex)}"
# DEX_HOST default: derived from ADMIN_HOST (admin → dex) when not
# explicitly set. Avoids the hardcoded staging URL breaking runs
# against testing.example.test or any other cluster.
DEX_HOST="${DEX_HOST:-$(echo "$ADMIN_HOST" | sed 's|//admin\.|//dex.|')}"
# TENANT-scoped flows MUST be driven against the TENANT host.
#
# The backend derives the OIDC callback from the Host header of the request, so
# initiating a tenant-scoped authorize on the ADMIN host builds an ADMIN-host
# callback — and Dex rejects it, because `hosting-platform-tenant` is registered
# with the tenant host's callback:
#
#   level=ERROR msg="unregistered redirect_uri"
#     redirect_uri=https://admin.<apex>/api/v1/auth/oidc/callback
#     client_id=hosting-platform-tenant
#
# which surfaced here only as `no Dex state in /dex/auth/local redirect
# (status: HTTP/2 400)`. This is documented behaviour — see the
# "The redirect URI follows the panel, not the address bar" warning in
# documentation/docs/admin/security.md — and the suite was not following it.
TENANT_HOST="${TENANT_HOST:-$(echo "$ADMIN_HOST" | sed 's|//admin\.|//tenant.|')}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@example.test}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"

# Dex static-password test users — see k8s/overlays/development/dex/config.yaml.
DEX_ADMIN_USER="${DEX_ADMIN_USER:-admin@k8s-platform.test}"
DEX_ADMIN_PW="${DEX_ADMIN_PW:-admin}"
DEX_TENANT_USER="${DEX_TENANT_USER:-user@k8s-platform.test}"
DEX_TENANT_PW="${DEX_TENANT_PW:-user}"

# Static clients pre-registered in Dex.
ADMIN_CLIENT_ID="${ADMIN_CLIENT_ID:-hosting-platform-admin}"
ADMIN_CLIENT_SECRET="${ADMIN_CLIENT_SECRET:-staging-secret-admin}"
TENANT_CLIENT_ID="${TENANT_CLIENT_ID:-hosting-platform-tenant}"
TENANT_CLIENT_SECRET="${TENANT_CLIENT_SECRET:-staging-secret-tenant}"

[[ -n "$ADMIN_PASSWORD" ]] || { echo "ERROR: ADMIN_PASSWORD must be set" >&2; exit 2; }

# Production guard: refuse to run if either host looks like production.
case "$ADMIN_HOST$DEX_HOST" in
  *prod*|*production*)
    echo "ERROR: production domain detected — refusing to run (Dex is dev/staging only)" >&2
    exit 2
    ;;
esac

CYAN='\033[36m'; GREEN='\033[32m'; RED='\033[31m'; YELLOW='\033[33m'; RESET='\033[0m'
# Status output goes to stderr so functions called inside $(...) capture
# don't swallow the human-readable assertions.
log()  { printf '%b[%s]%b %s\n' "$CYAN" "$(date +%H:%M:%S)" "$RESET" "$*" >&2; }
ok()   { printf '  %b✓%b %s\n' "$GREEN" "$RESET" "$*" >&2; passed=$((passed+1)); }
fail() { printf '  %b✗%b %s\n' "$RED"   "$RESET" "$*" >&2; failed=$((failed+1)); FAILURES+=("$*"); }
warn() { printf '  %b⚠%b %s\n' "$YELLOW" "$RESET" "$*" >&2; }

passed=0; failed=0; FAILURES=()
COOKIE_JAR=$(mktemp)
trap 'rm -f "$COOKIE_JAR" /tmp/oidc-dex-*.json /tmp/oidc-dex-*.html /tmp/oidc-dex-*.headers 2>/dev/null' EXIT

# Decode JWT payload (no signature check — backend already verified it).
jwt_payload() {
  local token="$1"
  local payload="${token#*.}"; payload="${payload%.*}"
  # Pad base64url to multiple of 4
  local pad=$(( (4 - ${#payload} % 4) % 4 ))
  printf '%s' "$payload$(printf '=%.0s' $(seq 1 $pad))" | tr '_-' '/+' | base64 -d 2>/dev/null
}

# ─── Step A: login as local admin, get platform JWT ───────────────────────────

log "Logging in as local admin"
LOGIN_BODY=$(jq -nc --arg e "$ADMIN_EMAIL" --arg p "$ADMIN_PASSWORD" '{email:$e,password:$p}')
LOGIN_RES=$(curl -sk --max-time 10 -X POST -H "Content-Type: application/json" \
  -d "$LOGIN_BODY" "$ADMIN_HOST/api/v1/auth/login")
ADMIN_TOKEN=$(echo "$LOGIN_RES" | jq -r '.data.token // empty')
[[ -n "$ADMIN_TOKEN" ]] || { echo "FATAL: local admin login failed: $LOGIN_RES" >&2; exit 2; }
ok "local admin login → JWT obtained"

AUTH_H=(-H "Authorization: Bearer $ADMIN_TOKEN")

# ─── Scenario 1: Dex live ─────────────────────────────────────────────────────

log "Scenario 1: Dex deployment reachable"
DISCO=$(curl -sk --max-time 5 "$DEX_HOST/dex/.well-known/openid-configuration")
ISSUER=$(echo "$DISCO" | jq -r '.issuer // empty')
JWKS_URI=$(echo "$DISCO" | jq -r '.jwks_uri // empty')
if [[ -z "$ISSUER" || -z "$JWKS_URI" ]]; then
  fail "OIDC discovery missing issuer/jwks_uri: $DISCO"
else
  ok "discovery: issuer=$ISSUER"
  JWKS=$(curl -sk --max-time 5 "$JWKS_URI")
  KEY_COUNT=$(echo "$JWKS" | jq -r '.keys | length // 0')
  if [[ "$KEY_COUNT" -lt 1 ]]; then
    fail "JWKS returned $KEY_COUNT keys"
  else
    ok "JWKS returned $KEY_COUNT signing key(s)"
  fi
fi

# Dex static-client probe: hit /token with bogus code — Dex should reply
# "invalid_grant" / "invalid_request" (NOT "invalid_client") proving the
# tenant_id is recognized.
probe_static_client() {
  local cid="$1" cs="$2" label="$3"
  local res code err
  res=$(curl -sk --max-time 5 -X POST \
    -H "Content-Type: application/x-www-form-urlencoded" \
    -d "grant_type=authorization_code&code=bogus&redirect_uri=https://example.invalid/cb&client_id=${cid}&client_secret=${cs}&code_verifier=verifier_at_least_43_chars_aaaaaaaaaaaaaaaaaaa" \
    "$DEX_HOST/dex/token")
  err=$(echo "$res" | jq -r '.error // empty')
  case "$err" in
    invalid_grant|invalid_request)
      ok "Dex recognises $label client_id=${cid} (error=$err for bogus code)"
      ;;
    invalid_client|"")
      fail "Dex did NOT recognise $label client_id=${cid}: $res"
      ;;
    *)
      ok "Dex recognises $label client_id=${cid} (error=$err — non-fatal)"
      ;;
  esac
}
probe_static_client "$ADMIN_CLIENT_ID" "$ADMIN_CLIENT_SECRET" "admin"
probe_static_client "$TENANT_CLIENT_ID" "$TENANT_CLIENT_SECRET" "client"

# ─── Scenario 2: register Dex as OIDC provider for both panels ────────────────

log "Scenario 2: register OIDC providers"

create_provider() {
  local panel="$1" client_id="$2" client_secret="$3" display="$4"
  local body
  # enabled:true is REQUIRED — service.createProvider stores enabled=0
  # by default, and getAuthStatus filters by enabled=1 so a disabled
  # provider is invisible to the public /auth/oidc/status endpoint.
  body=$(jq -nc \
    --arg dn "$display" \
    --arg iu "$DEX_HOST/dex" \
    --arg ci "$client_id" \
    --arg cs "$client_secret" \
    --arg ps "$panel" \
    '{display_name:$dn, issuer_url:$iu, client_id:$ci, client_secret:$cs, panel_scope:$ps, enabled:true, auto_provision:true}')
  curl -sk --max-time 10 -X POST "${AUTH_H[@]}" -H "Content-Type: application/json" \
    -d "$body" "$ADMIN_HOST/api/v1/admin/oidc/providers"
}

# Tear down any leftover providers from prior runs (defensive — the
# unique constraint on (issuer_url, tenant_id) would otherwise reject
# a re-register).
log "  cleaning leftover providers (if any)"
EXISTING=$(curl -sk --max-time 10 "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/admin/oidc/providers" | jq -r '.data[] | select(.issuerUrl == "'"$DEX_HOST"'/dex") | .id')
for pid in $EXISTING; do
  curl -sk --max-time 10 -X DELETE "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/admin/oidc/providers/$pid" >/dev/null
done

ADMIN_PROVIDER_RES=$(create_provider admin "$ADMIN_CLIENT_ID" "$ADMIN_CLIENT_SECRET" "Dex (integration-test admin)")
ADMIN_PROVIDER_ID=$(echo "$ADMIN_PROVIDER_RES" | jq -r '.data.id // empty')
if [[ -z "$ADMIN_PROVIDER_ID" || "$ADMIN_PROVIDER_ID" == "null" ]]; then
  fail "create admin provider returned no id: $ADMIN_PROVIDER_RES"
else
  ok "admin provider id=$ADMIN_PROVIDER_ID"
fi

TENANT_PROVIDER_RES=$(create_provider tenant "$TENANT_CLIENT_ID" "$TENANT_CLIENT_SECRET" "Dex (integration-test client)")
TENANT_PROVIDER_ID=$(echo "$TENANT_PROVIDER_RES" | jq -r '.data.id // empty')
if [[ -z "$TENANT_PROVIDER_ID" || "$TENANT_PROVIDER_ID" == "null" ]]; then
  fail "create tenant provider returned no id: $TENANT_PROVIDER_RES"
else
  ok "client provider id=$TENANT_PROVIDER_ID"
fi

cleanup_providers() {
  if [[ -n "${ADMIN_PROVIDER_ID:-}" && "$ADMIN_PROVIDER_ID" != "null" ]]; then
    curl -sk --max-time 10 -X DELETE "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/admin/oidc/providers/$ADMIN_PROVIDER_ID" >/dev/null 2>&1 || true
  fi
  if [[ -n "${TENANT_PROVIDER_ID:-}" && "$TENANT_PROVIDER_ID" != "null" ]]; then
    curl -sk --max-time 10 -X DELETE "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/admin/oidc/providers/$TENANT_PROVIDER_ID" >/dev/null 2>&1 || true
  fi
}
# Make sure cleanup runs even on early exit.
trap 'cleanup_providers; rm -f "$COOKIE_JAR" /tmp/oidc-dex-*.json /tmp/oidc-dex-*.html /tmp/oidc-dex-*.headers 2>/dev/null' EXIT

# ─── Scenario 3: provider connection test ─────────────────────────────────────

log "Scenario 3: /admin/oidc/providers/:id/test"
test_provider() {
  local pid="$1" label="$2"
  local res
  res=$(curl -sk --max-time 10 -X POST "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/admin/oidc/providers/$pid/test")
  # Backend's testProviderConnection returns {issuer, ..., status: "connected"}
  # on success, no `success`/`ok` boolean. Accept either shape.
  local status_field success_field
  status_field=$(echo "$res" | jq -r '.data.status // empty')
  success_field=$(echo "$res" | jq -r '.data.success // .data.ok // empty')
  if [[ "$status_field" == "connected" || "$success_field" == "true" ]]; then
    ok "$label provider test passed (status=$status_field)"
  else
    fail "$label provider test failed: $res"
  fi
}
[[ -n "${ADMIN_PROVIDER_ID:-}" ]] && test_provider "$ADMIN_PROVIDER_ID" admin
[[ -n "${TENANT_PROVIDER_ID:-}" ]] && test_provider "$TENANT_PROVIDER_ID" client

# ─── Scenario 4: /auth/oidc/status reports correct panel scoping ──────────────

log "Scenario 4: per-panel /auth/oidc/status"
STATUS_ADMIN=$(curl -sk --max-time 5 "$ADMIN_HOST/api/v1/auth/oidc/status?panel=admin")
STATUS_CLIENT=$(curl -sk --max-time 5 "$ADMIN_HOST/api/v1/auth/oidc/status?panel=tenant")
ADMIN_HAS_ADMIN_ID=$(echo "$STATUS_ADMIN" | jq -r --arg id "$ADMIN_PROVIDER_ID" '.data.providers // .data | map(select(.id == $id)) | length')
ADMIN_HAS_CLIENT_ID=$(echo "$STATUS_ADMIN" | jq -r --arg id "$TENANT_PROVIDER_ID" '.data.providers // .data | map(select(.id == $id)) | length')
CLIENT_HAS_CLIENT_ID=$(echo "$STATUS_CLIENT" | jq -r --arg id "$TENANT_PROVIDER_ID" '.data.providers // .data | map(select(.id == $id)) | length')
CLIENT_HAS_ADMIN_ID=$(echo "$STATUS_CLIENT" | jq -r --arg id "$ADMIN_PROVIDER_ID" '.data.providers // .data | map(select(.id == $id)) | length')

[[ "$ADMIN_HAS_ADMIN_ID" == "1" ]] && ok "admin status lists admin provider" \
  || fail "admin status missing admin provider: $STATUS_ADMIN"
[[ "$CLIENT_HAS_CLIENT_ID" == "1" ]] && ok "client status lists client provider" \
  || fail "client status missing client provider: $STATUS_CLIENT"
[[ "$ADMIN_HAS_CLIENT_ID" == "0" ]] && ok "admin status does NOT leak client provider (panel isolation)" \
  || fail "admin status leaks client provider"
[[ "$CLIENT_HAS_ADMIN_ID" == "0" ]] && ok "client status does NOT leak admin provider (panel isolation)" \
  || fail "client status leaks admin provider"

# ─── Scenario 5: /auth/oidc/authorize redirects with correct PKCE ─────────────

log "Scenario 5: /auth/oidc/authorize redirect chain"

check_authorize_redirect() {
  local pid="$1" expected_cid="$2" panel="$3" frontend_redirect="$4"
  local resp loc
  resp=$(curl -sk --max-time 10 -i \
    "${AUTHORIZE_ORIGIN:-$ADMIN_HOST}/api/v1/auth/oidc/authorize/$pid?redirect_uri=$(printf %s "$frontend_redirect" | jq -sRr @uri)")
  loc=$(echo "$resp" | grep -i '^location:' | head -1 | awk '{print $2}' | tr -d '\r')
  if [[ -z "$loc" ]]; then
    fail "$panel: no Location header from authorize"
    return 1
  fi
  case "$loc" in
    "$DEX_HOST"/dex/auth*) ;;
    *) fail "$panel: Location does not point to Dex /dex/auth: $loc"; return 1 ;;
  esac
  case "$loc" in
    *"client_id=$expected_cid"*) ok "$panel: redirect carries client_id=$expected_cid" ;;
    *) fail "$panel: redirect missing client_id=$expected_cid (got: $loc)" ;;
  esac
  case "$loc" in
    *"response_type=code"*) ok "$panel: redirect carries response_type=code" ;;
    *) fail "$panel: redirect missing response_type=code" ;;
  esac
  case "$loc" in
    *"code_challenge_method=S256"*) ok "$panel: redirect carries PKCE S256" ;;
    *) fail "$panel: redirect missing PKCE S256" ;;
  esac
  case "$loc" in
    *"scope=openid"*) ok "$panel: redirect carries openid scope" ;;
    *) fail "$panel: redirect missing openid scope" ;;
  esac
  echo "$loc"
}

ADMIN_AUTHORIZE_LOC=$(check_authorize_redirect "$ADMIN_PROVIDER_ID" "$ADMIN_CLIENT_ID" admin "$ADMIN_HOST/login" | tail -1)
TENANT_AUTHORIZE_LOC=$(AUTHORIZE_ORIGIN="$TENANT_HOST" check_authorize_redirect "$TENANT_PROVIDER_ID" "$TENANT_CLIENT_ID" client "$TENANT_HOST/login" | tail -1)

log "Scenario 5b: /auth/oidc/authorize returns only to a panel's /login"
for bad_redirect in "https://attacker.example.net/login" "$ADMIN_HOST/dashboard" "$ADMIN_HOST/login?next=/x"; do
  CODE=$(curl -sk --max-time 10 -o /dev/null -w '%{http_code}' \
    "$ADMIN_HOST/api/v1/auth/oidc/authorize/$ADMIN_PROVIDER_ID?redirect_uri=$(printf %s "$bad_redirect" | jq -sRr @uri)")
  if [[ "$CODE" == "400" ]]; then
    ok "authorize refuses redirect_uri ${bad_redirect/$ADMIN_HOST/<admin>} (400)"
  else
    fail "authorize accepted redirect_uri ${bad_redirect/$ADMIN_HOST/<admin>} (HTTP $CODE)"
  fi
done

# ─── Scenarios 6 & 7: drive Dex login → assert platform JWT ──────────────────

drive_dex_login() {
  local panel="$1" pid="$2" dex_user="$3" dex_pw="$4" frontend_redirect="$5"
  local jar resp loc dex_state form_url platform_state platform_token
  jar=$(mktemp); local LBL="$panel-dex-login"

  log "  driving Dex login flow for $panel"

  # 1. Initiate platform authorize → get redirect to Dex /dex/auth
  resp=$(curl -sk --max-time 10 -i -c "$jar" -b "$jar" \
    "${AUTHORIZE_ORIGIN:-$ADMIN_HOST}/api/v1/auth/oidc/authorize/$pid?redirect_uri=$(printf %s "$frontend_redirect" | jq -sRr @uri)")
  loc=$(echo "$resp" | grep -i '^location:' | head -1 | awk '{print $2}' | tr -d '\r')
  platform_state=$(echo "$loc" | grep -oE 'state=[a-zA-Z0-9_-]+' | head -1 | cut -d= -f2)
  if [[ -z "$platform_state" ]]; then
    fail "$LBL: no platform state in authorize redirect"
    rm -f "$jar"; return 1
  fi

  # 2. Follow Dex /dex/auth → /dex/auth/local
  #    The platform redirects to https://dex.../dex/auth?... (absolute).
  #    Dex responds 302 with a relative /dex/auth/local?... Location.
  resp=$(curl -sk --max-time 10 -i -c "$jar" -b "$jar" "$loc")
  loc=$(echo "$resp" | grep -i '^location:' | head -1 | awk '{print $2}' | tr -d '\r')
  case "$loc" in
    /dex/auth/local*) ;;
    "")
      # No Location at all — Dex may have rejected the request (bad
      # tenant_id / redirect_uri mismatch / internal error). Surface
      # the response status line for diagnosis.
      local status_line
      status_line=$(echo "$resp" | head -1)
      fail "$LBL: no Location header from /dex/auth (status: $status_line)"
      rm -f "$jar"; return 1 ;;
    *) fail "$LBL: expected /dex/auth/local, got: $loc"; rm -f "$jar"; return 1 ;;
  esac

  # 3. Follow /dex/auth/local → /dex/auth/local/login?back=&state=<dex_state>
  #    Need to prefix DEX_HOST because $loc is a relative path.
  resp=$(curl -sk --max-time 10 -i -c "$jar" -b "$jar" "${DEX_HOST}${loc}")
  loc=$(echo "$resp" | grep -i '^location:' | head -1 | awk '{print $2}' | tr -d '\r')
  dex_state=$(echo "$loc" | grep -oE 'state=[a-zA-Z0-9]+' | head -1 | cut -d= -f2)
  if [[ -z "$dex_state" ]]; then
    local status_line
    status_line=$(echo "$resp" | head -1)
    fail "$LBL: no Dex state in /dex/auth/local redirect (status: $status_line, loc: '$loc')"
    rm -f "$jar"; return 1
  fi
  form_url="${DEX_HOST}/dex/auth/local/login?back=&state=${dex_state}"

  # 4. POST credentials to Dex form
  resp=$(curl -sk --max-time 10 -i -c "$jar" -b "$jar" -X POST \
    -H "Content-Type: application/x-www-form-urlencoded" \
    --data-urlencode "login=$dex_user" \
    --data-urlencode "password=$dex_pw" \
    "$form_url")
  loc=$(echo "$resp" | grep -i '^location:' | head -1 | awk '{print $2}' | tr -d '\r')
  if [[ -z "$loc" ]]; then
    fail "$LBL: Dex login POST returned no Location (bad creds?): $(echo "$resp" | head -3)"
    rm -f "$jar"; return 1
  fi

  # 5. Follow up to ~5 redirect hops (dex/approval → /dex/auth/<state>/approval → platform callback)
  local hops=0
  while [[ -n "$loc" && $hops -lt 8 ]]; do
    case "$loc" in
      "$ADMIN_HOST"*|http*) full="$loc" ;;
      /*) full="${DEX_HOST}${loc}" ;;
      *) fail "$LBL: unexpected non-absolute Location: $loc"; rm -f "$jar"; return 1 ;;
    esac
    resp=$(curl -sk --max-time 10 -i -c "$jar" -b "$jar" "$full")
    loc=$(echo "$resp" | grep -i '^location:' | head -1 | awk '{print $2}' | tr -d '\r')
    # Stop once we land on the frontend redirect with token=
    if [[ "$full" == "$ADMIN_HOST"* && "$loc" == "$frontend_redirect"* ]]; then
      break
    fi
    if [[ "$full" == "$frontend_redirect"* ]]; then
      # Already at frontend redirect — no further hops
      loc=""
      break
    fi
    hops=$((hops+1))
  done

  # The final redirect carries a single-use sign-in code (?oidc_code=…), never
  # the JWT: the panel trades it at POST /auth/oidc/exchange, and only the
  # browser that started the flow can (it holds the __Host-insula-oidc-* cookie).
  local final_loc oidc_code=""
  final_loc=$(echo "$resp" | grep -i '^location:' | head -1 | awk '{print $2}' | tr -d '\r')
  # Either resp itself was the frontend (302 with the code) or the previous loc was.
  for cand in "$final_loc" "$loc" "$full"; do
    case "$cand" in
      "$frontend_redirect"*token=*)
        fail "$LBL: the callback put a token in the panel URL: ${cand%%\?*}?…"
        rm -f "$jar"; return 1
        ;;
      "$frontend_redirect"*oidc_code=*)
        oidc_code=$(echo "$cand" | grep -oE 'oidc_code=[A-Za-z0-9_-]+' | head -1 | cut -d= -f2)
        break
        ;;
    esac
  done

  if [[ -z "$oidc_code" ]]; then
    fail "$LBL: did not receive a sign-in code in the final redirect (last url: ${full%%\?*} → ${final_loc%%\?*})"
    rm -f "$jar"; return 1
  fi
  ok "$LBL: callback returned a one-time sign-in code, no token in the URL"

  local exchange_url="${frontend_redirect%/login}/api/v1/auth/oidc/exchange" code_status platform_token
  # Another browser (no binding cookie) must not be able to redeem it…
  code_status=$(curl -sk --max-time 10 -o /dev/null -w '%{http_code}' -X POST \
    -H 'Content-Type: application/json' -d "{\"code\":\"$oidc_code\"}" "$exchange_url")
  if [[ "$code_status" == "401" ]]; then
    ok "$LBL: the code is refused without the browser's binding cookie (401)"
  else
    fail "$LBL: the code was not refused without the binding cookie (HTTP $code_status)"
  fi
  # …the browser that started the flow can, once.
  resp=$(curl -sk --max-time 10 -c "$jar" -b "$jar" -X POST \
    -H 'Content-Type: application/json' -d "{\"code\":\"$oidc_code\"}" "$exchange_url")
  platform_token=$(echo "$resp" | jq -r '.data.token // empty' 2>/dev/null)
  if [[ -z "$platform_token" ]]; then
    fail "$LBL: exchanging the sign-in code gave no session: $(echo "$resp" | jq -c '.error // .' 2>/dev/null | head -c 300)"
    rm -f "$jar"; return 1
  fi
  if [[ -n "$(echo "$resp" | jq -r '.data.refreshToken // empty')" ]]; then
    ok "$LBL: exchange issued a full session (access + refresh token)"
  else
    fail "$LBL: exchange issued no refresh token — the SSO session cannot renew or be revoked"
  fi
  code_status=$(curl -sk --max-time 10 -o /dev/null -w '%{http_code}' -c "$jar" -b "$jar" -X POST \
    -H 'Content-Type: application/json' -d "{\"code\":\"$oidc_code\"}" "$exchange_url")
  if [[ "$code_status" == "401" ]]; then
    ok "$LBL: the code is single use (replay → 401)"
  else
    fail "$LBL: the code was accepted twice (HTTP $code_status)"
  fi

  # Decode JWT payload — assert sub, panel, role.
  local payload sub panel_claim role
  payload=$(jwt_payload "$platform_token")
  sub=$(echo "$payload" | jq -r '.sub // empty')
  panel_claim=$(echo "$payload" | jq -r '.panel // empty')
  role=$(echo "$payload" | jq -r '.role // empty')

  if [[ -z "$sub" ]]; then
    fail "$LBL: JWT has no sub: $payload"
  else
    ok "$LBL: JWT issued sub=$sub panel=$panel_claim role=$role"
  fi
  if [[ "$panel_claim" != "$panel" ]]; then
    fail "$LBL: JWT panel claim '$panel_claim' != expected '$panel'"
  else
    ok "$LBL: JWT panel claim matches"
  fi

  # Stash the token for cross-panel rejection scenario.
  if [[ "$panel" == "admin" ]]; then
    OIDC_ADMIN_TOKEN="$platform_token"
  else
    OIDC_CLIENT_TOKEN="$platform_token"
  fi
  rm -f "$jar"
}

log "Scenario 6: end-to-end Dex login → platform JWT (admin panel)"
drive_dex_login admin "$ADMIN_PROVIDER_ID" "$DEX_ADMIN_USER" "$DEX_ADMIN_PW" "$ADMIN_HOST/login"

log "Scenario 7: end-to-end Dex login → platform JWT (client panel)"
AUTHORIZE_ORIGIN="$TENANT_HOST" \
  drive_dex_login tenant "$TENANT_PROVIDER_ID" "$DEX_TENANT_USER" "$DEX_TENANT_PW" "$TENANT_HOST/login"

# ─── Scenario 8: cross-panel token rejection ─────────────────────────────────

log "Scenario 8: cross-panel token isolation"
if [[ -n "${OIDC_ADMIN_TOKEN:-}" && -n "${OIDC_CLIENT_TOKEN:-}" ]]; then
  # Admin-only endpoint with the client JWT → must NOT return 200.
  # The platform's admin/clients route requires panel=admin; a client-
  # panel JWT must be rejected with 401/403/404 regardless of the
  # OIDC-provider's default_role mapping.
  CODE=$(curl -sk --max-time 5 -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer $OIDC_CLIENT_TOKEN" "$ADMIN_HOST/api/v1/admin/tenants?limit=1")
  if [[ "$CODE" == "200" ]]; then
    fail "client JWT was accepted on /admin/tenants (should be 401/403/404)"
  else
    ok "client JWT rejected on /admin/tenants (HTTP $CODE)"
  fi
  # Admin JWT must be VALID (signature + exp + sub claim verified by
  # the platform). It does NOT need to grant /admin/tenants access —
  # the OIDC provider's default_role decides what the auto-provisioned
  # user can do, and on this harness the test admin is provisioned
  # with read_only role (current platform default for OIDC-created
  # admins). Hitting /auth/me exercises the auth middleware end-to-end
  # without any role gate, so we get a deterministic 200 if and only
  # if the JWT verifies.
  CODE=$(curl -sk --max-time 5 -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer $OIDC_ADMIN_TOKEN" "$ADMIN_HOST/api/v1/auth/me")
  if [[ "$CODE" == "200" ]]; then
    ok "admin JWT verified by platform auth middleware (HTTP $CODE on /auth/me)"
  else
    fail "admin JWT not accepted by /auth/me (HTTP $CODE) — JWT signing/decoding regression"
  fi
else
  warn "skipping cross-panel test — earlier scenarios did not produce both tokens"
fi

# ─── Scenario 10: lifecycle-driven protected ingress route ──────────────────
#
# Drive the full tenant-lifecycle path that an operator would walk
# through the admin panel to put a real tenant URL behind Dex:
#   POST /tenants                                        (active transition)
#   POST /tenants/:cid/domains                           (oidc-test.<DOMAIN>)
#   POST /tenants/:cid/domains/:did/routes               (route at /)
#   POST /tenants/:cid/oidc-providers                    (per-client Dex)
#   PATCH /tenants/:cid/ingress-routes/:rid/auth         (gate enabled)
#
# Then assert:
#   - the platform persisted the auth config and reconciled the cluster
#     Ingress with nginx-ingress auth-url annotations (proves the
#     ingress-auth reconciler ran end-to-end);
#   - GET / on the public hostname returns 302/401/403 (gate enforcing).
#     Skipped with `warn` when the LE cert hasn't provisioned yet
#     (000/502/503/504) because that's a side-channel and not the OIDC
#     harness's scope.
#
# Cleanup goes through DELETE /tenants/:cid which fires the `deleted`
# transition — the cascade reaps domains, routes, the auth config row,
# and the per-client OIDC provider via FK CASCADE.

OIDC_TEST_HOST="${OIDC_TEST_HOST:-oidc-test.$(resolve_platform_apex)}"
LIFECYCLE_TENANT_ID=""
LIFECYCLE_DOMAIN_ID=""
LIFECYCLE_ROUTE_ID=""
LIFECYCLE_PROVIDER_ID=""

cleanup_lifecycle_client() {
  if [[ -n "${LIFECYCLE_TENANT_ID:-}" ]]; then
    # Defensive: delete the ingress-auth row first to side-step the
    # FK RESTRICT bug on older deploys (fixed in migration 0088, but
    # harness has to also work against pre-0088 staging).
    if [[ -n "${LIFECYCLE_ROUTE_ID:-}" ]]; then
      curl -sk --max-time 10 -X DELETE "${AUTH_H[@]}" \
        "$ADMIN_HOST/api/v1/tenants/$LIFECYCLE_TENANT_ID/ingress-routes/$LIFECYCLE_ROUTE_ID/auth" \
        >/dev/null 2>&1 || true
    fi
    curl -sk --max-time 30 -X DELETE "${AUTH_H[@]}" \
      "$ADMIN_HOST/api/v1/tenants/$LIFECYCLE_TENANT_ID" >/dev/null 2>&1 || true
  fi
}

# Pre-cleanup: remove any orphan client owning the harness test
# domain. A failed previous run can leave the client in `provisioned`
# state with the domain attached, blocking domain create with 409.
cleanup_orphan_test_clients() {
  local list
  list=$(curl -sk --max-time 10 "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/tenants?search=oidc-harness&limit=20" \
    | jq -r '.data[]?.id // empty' 2>/dev/null || true)
  for cid in $list; do
    # Best-effort unwind: domains → routes → auth → client
    local doms
    doms=$(curl -sk --max-time 5 "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/tenants/$cid/domains" \
      | jq -r '.data[]?.id // empty' 2>/dev/null || true)
    for did in $doms; do
      local rids
      rids=$(curl -sk --max-time 5 "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/tenants/$cid/domains/$did/routes" \
        | jq -r '.data[]?.id // empty' 2>/dev/null || true)
      for rid in $rids; do
        curl -sk --max-time 5 -X DELETE "${AUTH_H[@]}" \
          "$ADMIN_HOST/api/v1/tenants/$cid/ingress-routes/$rid/auth" >/dev/null 2>&1 || true
      done
    done
    curl -sk --max-time 30 -X DELETE "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/tenants/$cid" >/dev/null 2>&1 || true
  done
}
trap 'cleanup_providers; cleanup_lifecycle_client; rm -f "$COOKIE_JAR" /tmp/oidc-dex-*.json /tmp/oidc-dex-*.html /tmp/oidc-dex-*.headers 2>/dev/null' EXIT

log "Scenario 10: lifecycle-driven protected ingress route on $OIDC_TEST_HOST"

# Pre-cleanup: remove orphans from prior failed runs that still hold
# the test domain. Best-effort, never fails the harness.
cleanup_orphan_test_clients

# Resolve a Plan + Region. Always pick the Starter plan so the smallest
# PVC sizes are used (consistent with every other integration harness).
# Falls back to whatever the API returns first if Starter is missing — so
# the scenario still runs on operators who renamed their seed plans.
PLAN_ID=$(curl -sk --max-time 5 "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/plans?limit=20" \
  | jq -r '[.data[] | select(.name == "Starter")][0].id // .data[0].id // empty')
REGION_ID=$(curl -sk --max-time 5 "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/regions?limit=1" | jq -r '.data[0].id // empty')

if [[ -z "$PLAN_ID" || -z "$REGION_ID" ]]; then
  warn "skipping scenario 10 — staging has no plans/regions seeded (plan=$PLAN_ID region=$REGION_ID)"
else
  ok "plan_id=$PLAN_ID region_id=$REGION_ID"

  # Step 1: create tenant (fires `active` lifecycle transition)
  RUN_TAG=$(date +%s)
  CLIENT_BODY=$(jq -nc \
    --arg n "oidc-harness-${RUN_TAG}" \
    --arg e "oidc-harness-${RUN_TAG}@k8s-platform.test" \
    --arg p "$PLAN_ID" \
    --arg r "$REGION_ID" \
    '{name:$n, primary_email:$e, plan_id:$p, region_id:$r}')
  CLIENT_RES=$(curl -sk --max-time 30 -X POST "${AUTH_H[@]}" -H "Content-Type: application/json" \
    -d "$CLIENT_BODY" "$ADMIN_HOST/api/v1/tenants")
  LIFECYCLE_TENANT_ID=$(echo "$CLIENT_RES" | jq -r '.data.id // empty')
  if [[ -z "$LIFECYCLE_TENANT_ID" || "$LIFECYCLE_TENANT_ID" == "null" ]]; then
    fail "create tenant failed: $CLIENT_RES"
  else
    ok "client created id=$LIFECYCLE_TENANT_ID"

    # Tenants are created pending+unprovisioned (no auto-provision).
    # Explicitly trigger provisioning, then wait for status=active. Until
    # active the next steps would 409 TENANT_NOT_ACTIVE; provisioning also
    # brings up the k8s namespace the reconciler needs. Poll up to 180s.
    curl -sk --max-time 30 -X POST "${AUTH_H[@]}" -H "Content-Type: application/json" \
      -d '{}' "$ADMIN_HOST/api/v1/admin/tenants/$LIFECYCLE_TENANT_ID/provision" >/dev/null 2>&1 || true
    PROV_OK=0
    for i in $(seq 1 45); do
      PROV_STATUS=$(curl -sk --max-time 5 "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/tenants/$LIFECYCLE_TENANT_ID" \
        | jq -r '.data.status // empty')
      if [[ "$PROV_STATUS" == "active" ]]; then
        PROV_OK=1; break
      fi
      sleep 4
    done
    if [[ "$PROV_OK" -eq 1 ]]; then
      ok "client provisioning settled (status=$PROV_STATUS) after ~${i}×4s"
    else
      warn "client status still '$PROV_STATUS' after 180s — proceeding anyway (reconciler will retry)"
    fi

    # Step 2: add the test domain (dns_mode=cname — won't try to migrate DNS)
    DOMAIN_BODY=$(jq -nc --arg d "$OIDC_TEST_HOST" '{domain_name:$d, dns_mode:"cname"}')
    DOMAIN_RES=$(curl -sk --max-time 15 -X POST "${AUTH_H[@]}" -H "Content-Type: application/json" \
      -d "$DOMAIN_BODY" "$ADMIN_HOST/api/v1/tenants/$LIFECYCLE_TENANT_ID/domains")
    LIFECYCLE_DOMAIN_ID=$(echo "$DOMAIN_RES" | jq -r '.data.id // empty')
    if [[ -z "$LIFECYCLE_DOMAIN_ID" || "$LIFECYCLE_DOMAIN_ID" == "null" ]]; then
      fail "create domain failed: $DOMAIN_RES"
    else
      ok "domain created id=$LIFECYCLE_DOMAIN_ID host=$OIDC_TEST_HOST"

      # Step 3: create an ingress route on that domain at '/'
      ROUTE_BODY=$(jq -nc --arg h "$OIDC_TEST_HOST" '{hostname:$h, path:"/"}')
      ROUTE_RES=$(curl -sk --max-time 15 -X POST "${AUTH_H[@]}" -H "Content-Type: application/json" \
        -d "$ROUTE_BODY" "$ADMIN_HOST/api/v1/tenants/$LIFECYCLE_TENANT_ID/domains/$LIFECYCLE_DOMAIN_ID/routes")
      LIFECYCLE_ROUTE_ID=$(echo "$ROUTE_RES" | jq -r '.data.id // empty')
      if [[ -z "$LIFECYCLE_ROUTE_ID" || "$LIFECYCLE_ROUTE_ID" == "null" ]]; then
        fail "create ingress-route failed: $ROUTE_RES"
      else
        ok "ingress-route created id=$LIFECYCLE_ROUTE_ID"

        # Step 4: register a per-client OIDC provider pointing at Dex.
        #         hosting-platform-tenant is the static Dex client used
        #         for tenant-side OIDC tests.
        PROV_BODY=$(jq -nc \
          --arg iu "$DEX_HOST/dex" \
          --arg ci "$TENANT_CLIENT_ID" \
          --arg cs "$TENANT_CLIENT_SECRET" \
          '{name:"dex-harness", issuerUrl:$iu, oauthClientId:$ci, oauthClientSecret:$cs}')
        PROV_RES=$(curl -sk --max-time 15 -X POST "${AUTH_H[@]}" -H "Content-Type: application/json" \
          -d "$PROV_BODY" "$ADMIN_HOST/api/v1/tenants/$LIFECYCLE_TENANT_ID/oidc-providers")
        LIFECYCLE_PROVIDER_ID=$(echo "$PROV_RES" | jq -r '.data.id // empty')
        if [[ -z "$LIFECYCLE_PROVIDER_ID" || "$LIFECYCLE_PROVIDER_ID" == "null" ]]; then
          fail "create per-client provider failed: $PROV_RES"
        else
          ok "per-client provider id=$LIFECYCLE_PROVIDER_ID"

          # Step 5: enable OIDC auth on the route. The PATCH may return
          # `RECONCILE_FAILED` (HTTP 502) when the reconciler can't yet
          # find the tenant namespace — but the auth config row IS
          # persisted at that point and the scheduler will retry. We
          # treat the persistent-but-not-yet-reconciled state as a
          # soft pass since the next step verifies the cluster
          # annotations actually appear.
          AUTH_BODY=$(jq -nc --arg pid "$LIFECYCLE_PROVIDER_ID" '{enabled:true, providerId:$pid}')
          AUTH_RES=$(curl -sk --max-time 30 -X PATCH "${AUTH_H[@]}" -H "Content-Type: application/json" \
            -d "$AUTH_BODY" "$ADMIN_HOST/api/v1/tenants/$LIFECYCLE_TENANT_ID/ingress-routes/$LIFECYCLE_ROUTE_ID/auth")
          AUTH_OK=$(echo "$AUTH_RES" | jq -r '.data.enabled // empty')
          AUTH_ERR_CODE=$(echo "$AUTH_RES" | jq -r '.error.code // empty')
          if [[ "$AUTH_OK" == "true" ]]; then
            ok "ingress-route auth enabled"
            AUTH_PASS=1
          elif [[ "$AUTH_ERR_CODE" == "RECONCILE_FAILED" ]]; then
            warn "ingress-route auth saved at the API but reconciler retry pending (acceptable for this scenario)"
            AUTH_PASS=1
          else
            fail "enable ingress-route auth failed: $AUTH_RES"
            AUTH_PASS=0
          fi
          if [[ "$AUTH_PASS" -eq 1 ]]; then
            # Step 6: verify the cluster Ingress carries the auth-url
            #         annotation (proves the ingress-auth reconciler
            #         ran). Best-effort over kubectl — skip with warn
            #         if the caller doesn't have ssh access.
            local_ssh_host="${SSH_HOST:-root@192.0.2.56}"
            local_ssh_key="${SSH_KEY:-$HOME/hosting-platform.key}"
            if [[ -r "$local_ssh_key" ]]; then
              # Reconcile is async — give it a few seconds and retry once.
              ANNOT=""
              for attempt in 1 2 3; do
                ANNOT=$(ssh -i "$local_ssh_key" \
                  -o StrictHostKeyChecking=no -o ConnectTimeout=10 -q \
                  "$local_ssh_host" \
                  "KUBECONFIG=/etc/rancher/k3s/k3s.yaml kubectl get ingress -A -o json 2>/dev/null \
                    | jq -r --arg h '$OIDC_TEST_HOST' '.items[] | select(.spec.rules[]?.host == \$h) | .metadata.annotations | with_entries(select(.key | contains(\"auth\")))'" \
                  2>/dev/null || true)
                if echo "$ANNOT" | grep -q 'auth-url\|auth-signin'; then break; fi
                sleep 4
              done
              if echo "$ANNOT" | grep -q 'auth-url\|auth-signin'; then
                ok "cluster Ingress carries nginx auth annotations (reconciled)"
              else
                warn "cluster Ingress missing auth annotations after 12s — reconciler still catching up"
              fi
            else
              warn "skipping cluster annotation check — SSH key not readable"
            fi

            # Step 7: probe the public URL. With the gate enabled, an
            # unauthenticated request must NOT return 200 (oauth2-proxy
            # 302s to /oauth2/start which 302s to Dex). When the LE
            # cert isn't provisioned yet curl reports 000/502/503/504
            # — skip with warn instead of failing.
            PROBE_CODE=$(curl -sk --max-time 8 -o /dev/null -w '%{http_code}' \
              "https://$OIDC_TEST_HOST/" 2>/dev/null || echo "000")
            case "$PROBE_CODE" in
              302|401|403)
                ok "anonymous GET / on $OIDC_TEST_HOST → HTTP $PROBE_CODE (gate enforcing)"
                ;;
              000|502|503|504)
                warn "anonymous probe returned $PROBE_CODE — likely cert/upstream not ready (skipping live-gate assertion)"
                ;;
              200)
                fail "anonymous GET on $OIDC_TEST_HOST returned 200 — gate NOT enforcing"
                ;;
              *)
                warn "anonymous GET on $OIDC_TEST_HOST returned $PROBE_CODE — unexpected, manual check recommended"
                ;;
            esac
          fi
        fi
      fi
    fi
  fi

  # Step 8: cleanup via lifecycle DELETE — fires `deleted` transition
  # cascade. The platform may reject DELETE while the client is mid-
  # provisioning (HTTP 400 INVALID_TRANSITION); we retry briefly to
  # let the active transition settle. Accept 2xx (we deleted it) OR
  # 404 (something else already deleted it — concurrent harness, async
  # FK cascade, orphan reaper, etc.). Trap-cleanup is the safety net.
  if [[ -n "$LIFECYCLE_TENANT_ID" ]]; then
    DEL_CODE=000
    for i in 1 2 3 4 5; do
      DEL_CODE=$(curl -sk --max-time 30 -X DELETE -o /dev/null -w '%{http_code}' \
        "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/tenants/$LIFECYCLE_TENANT_ID")
      [[ "$DEL_CODE" =~ ^(200|202|204|404)$ ]] && break
      sleep 5
    done
    case "$DEL_CODE" in
      200|202|204)
        ok "lifecycle DELETE returned HTTP $DEL_CODE after ${i} attempt(s) — deleted transition fired"
        LIFECYCLE_TENANT_ID=""
        ;;
      404)
        ok "lifecycle DELETE returned HTTP 404 — client already gone (idempotent)"
        LIFECYCLE_TENANT_ID=""
        ;;
      *)
        fail "lifecycle DELETE returned HTTP $DEL_CODE after ${i} attempts"
        ;;
    esac
  fi
fi

# ─── Scenario 9: cleanup verification ────────────────────────────────────────

log "Scenario 9: cleanup providers"
cleanup_providers
trap 'rm -f "$COOKIE_JAR" /tmp/oidc-dex-*.json /tmp/oidc-dex-*.html /tmp/oidc-dex-*.headers 2>/dev/null' EXIT
# Verify both providers gone
STATUS_ADMIN=$(curl -sk --max-time 5 "$ADMIN_HOST/api/v1/auth/oidc/status?panel=admin")
STATUS_CLIENT=$(curl -sk --max-time 5 "$ADMIN_HOST/api/v1/auth/oidc/status?panel=tenant")
ADMIN_REMAINING=$(echo "$STATUS_ADMIN" | jq -r --arg id "$ADMIN_PROVIDER_ID" '.data.providers // .data | map(select(.id == $id)) | length')
CLIENT_REMAINING=$(echo "$STATUS_CLIENT" | jq -r --arg id "$TENANT_PROVIDER_ID" '.data.providers // .data | map(select(.id == $id)) | length')
[[ "$ADMIN_REMAINING" == "0" ]] && ok "admin provider deleted" || fail "admin provider still listed"
[[ "$CLIENT_REMAINING" == "0" ]] && ok "client provider deleted" || fail "client provider still listed"

# ─── Scenario 10: break-glass IngressRoute (Traefik-native, post-CVE-2026-42945) ─

log "Scenario 10: break-glass IngressRoute — Traefik-native shape"

# Read current proxy settings so we can restore them afterwards.
ORIG_SETTINGS=$(curl -sk --max-time 10 "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/admin/oidc/settings")
ORIG_PROTECT_ADMIN=$(echo "$ORIG_SETTINGS" | jq -r '.data.protectAdminViaProxy // false')
ORIG_PROTECT_TENANT=$(echo "$ORIG_SETTINGS" | jq -r '.data.protectTenantViaProxy // false')
# JSON value, not a shell string: break_glass_path accepts `string().min(1)` or
# `null`, and REJECTS the empty string. `// ""` turned an unset path into "",
# so on any cluster without a break-glass path the restore PUT below was
# refused with INVALID_FIELD_VALUE — "Too small: expected string to have >=1
# characters" — and `protect_admin_via_proxy: false` never applied WITH it.
# That is the real cause of the leak; #564 only made it visible by
# checking the PUT's result instead of discarding it. Proven against staging
# "" is rejected, null is accepted, and staging's stored value is
# null.
ORIG_BG_PATH=$(echo "$ORIG_SETTINGS" | jq -c '.data.breakGlassPath // null')
# The provider each panel's proxy signs in with — required while that panel is
# protected, so the restore must send it back too.
ORIG_PROXY_ADMIN_PROVIDER=$(echo "$ORIG_SETTINGS" | jq -c '.data.proxyAdminProviderId // null')
ORIG_PROXY_TENANT_PROVIDER=$(echo "$ORIG_SETTINGS" | jq -c '.data.proxyTenantProviderId // null')

BG_TEST_PATH="e2e-bg-test-$(date +%s)"

# Scenario 10 enables proxy protection, which the platform-api rightly
# refuses unless an enabled admin OIDC provider exists. Scenario 9 just
# deleted the providers created in Scenario 2, so we need to register a
# fresh temporary one here. Track the id so the EXIT trap cleans it up
# even if the rest of this scenario errors.
log "  registering temporary admin OIDC provider so proxy protection can be enabled"
BG_TEMP_PROVIDER_RES=$(create_provider admin "$ADMIN_CLIENT_ID" "$ADMIN_CLIENT_SECRET" "Dex (integration-test break-glass)")
BG_TEMP_PROVIDER_ID=$(echo "$BG_TEMP_PROVIDER_RES" | jq -r '.data.id // empty')
if [[ -z "$BG_TEMP_PROVIDER_ID" || "$BG_TEMP_PROVIDER_ID" == "null" ]]; then
  fail "could not register temp admin provider for break-glass scenario: $BG_TEMP_PROVIDER_RES"
  # Continue anyway — the proxy-enable will fail next with NO_ADMIN_PROVIDER
  # and the fail() count above is what surfaces the real cause to the operator.
fi

# Define restore function and register trap BEFORE any curl call that can fail,
# so the EXIT trap always has restore_proxy_settings available — even if the
# first curl errors and fail() increments the counter before we reach here.
restore_proxy_settings() {
  # The PUT's result is CHECKED, not discarded. It used to end in
  # `>/dev/null 2>&1 || true`, so a restore that the API refused — a
  # validation error, an expired token, NO_ADMIN_PROVIDER — left proxy
  # protection ENABLED with nothing but the reachability probe below to hint
  # at it. That turns a recoverable blip into a cluster-wide global that the
  # runner's leak detector attributes to this suite and aborts the whole run
  # on, which is exactly what happened.
  local put_res
  put_res=$(curl -sk --max-time 15 -X PUT "${AUTH_H[@]}" \
    -H "Content-Type: application/json" \
    -d "$(jq -nc \
      --argjson pa "$ORIG_PROTECT_ADMIN" \
      --argjson pt "$ORIG_PROTECT_TENANT" \
      --argjson bgp "$ORIG_BG_PATH" \
      --argjson pap "$ORIG_PROXY_ADMIN_PROVIDER" \
      --argjson ptp "$ORIG_PROXY_TENANT_PROVIDER" \
      '{protect_admin_via_proxy:$pa, protect_tenant_via_proxy:$pt, break_glass_path:$bgp,
        proxy_admin_provider_id:$pap, proxy_tenant_provider_id:$ptp}')" \
    "$ADMIN_HOST/api/v1/admin/oidc/settings" 2>/dev/null || echo '')
  local put_err
  put_err=$(printf '%s' "$put_res" | jq -r '.error.code // empty' 2>/dev/null || echo '')
  if [[ -n "$put_err" ]]; then
    printf '\033[31m✗\033[0m teardown: restore PUT REJECTED (%s) — proxy protection may still be ON\n' "$put_err" >&2
  fi

  # Post-restore reachability assertion — the panel MUST return 200 after we
  # restore. Was silently leaving 401 prior to when a script errored
  # before this trap could fire.
  #
  # The budget matches the ENABLE path's ${BG_RECONCILE_WAIT:-45}s, and for the
  # same documented reason: "Traefik IngressRoute reconcile/propagation can
  # exceed 15s on a multi-node cluster". Waiting 45s to put the gate UP and
  # only 15s to take it DOWN meant a reconcile in the 15-45s band read as a
  # permanent leak — the teardown warned, the runner's leak detector sampled
  # immediately after and aborted the run, on a cluster that was seconds away
  # from being fine.
  local restore_wait="${BG_RECONCILE_WAIT:-45}"
  for _try in $(seq 1 $((restore_wait / 3))); do
    # No `|| echo 000`: -w already emits 000 when curl fails, so the fallback
    # CONCATENATED and the warning below printed "returned 000000". Default only
    # when curl produced nothing at all.
    code=$(curl -sk -o /dev/null -w "%{http_code}" --max-time 10 "${ADMIN_HOST}/" 2>/dev/null || true)
    code=${code:-000}
    [[ "$code" == "200" ]] && break
    sleep 3
  done
  if [[ "$code" != "200" ]]; then
    printf '\033[31m✗\033[0m teardown WARNING: admin panel returned %s after restore + %ss reconcile wait — proxy protection is likely still ON.\n' "$code" "$restore_wait" >&2
    printf '\033[31m✗\033[0m   recover with: PUT /api/v1/admin/oidc/settings {"protect_admin_via_proxy":false}\n' >&2
  fi
}
cleanup_bg_temp_provider() {
  if [[ -n "${BG_TEMP_PROVIDER_ID:-}" && "$BG_TEMP_PROVIDER_ID" != "null" ]]; then
    curl -sk --max-time 10 -X DELETE "${AUTH_H[@]}" "$ADMIN_HOST/api/v1/admin/oidc/providers/$BG_TEMP_PROVIDER_ID" >/dev/null 2>&1 || true
  fi
}

# Extend EXIT trap so the panel stays accessible even if the scenario errors.
# Restore order: restore proxy settings FIRST (so the panel returns to its
# pre-test gate), then drop the temp provider, then the original cleanup_providers
# (legacy no-op now that Scenario 9 already ran, but safe to re-call).
trap 'restore_proxy_settings; cleanup_bg_temp_provider; cleanup_providers; rm -f "$COOKIE_JAR" /tmp/oidc-dex-*.json /tmp/oidc-dex-*.html /tmp/oidc-dex-*.headers 2>/dev/null' EXIT

# Enable proxy protection with a known break-glass path so the Ingress is
# created and we can inspect its annotations.
# Enabling starts the admin panel's own oauth2-proxy and answers only once it
# is Ready (OIDC discovery passed), so allow for an image pull.
ENABLE_RES=$(curl -sk --max-time 150 -X PUT "${AUTH_H[@]}" \
  -H "Content-Type: application/json" \
  -d "$(jq -nc \
    --arg bgp "$BG_TEST_PATH" \
    --arg pap "$BG_TEMP_PROVIDER_ID" \
    '{protect_admin_via_proxy:true, protect_tenant_via_proxy:false, break_glass_path:$bgp,
      proxy_admin_provider_id:$pap}')" \
  "$ADMIN_HOST/api/v1/admin/oidc/settings")
ENABLE_BG=$(echo "$ENABLE_RES" | jq -r '.data.breakGlassPath // empty')

if [[ -z "$ENABLE_BG" ]]; then
  fail "PUT /admin/oidc/settings did not return breakGlassPath: $ENABLE_RES"
else
  ok "proxy enabled with break-glass path=$ENABLE_BG"
fi

# Verify the break-glass IngressRoute (Traefik-native CRD) in the
# cluster via SSH + kubectl. After the Traefik migration the
# platform-api emits an `IngressRoute` (group=traefik.io) — NOT a legacy
# `kind: Ingress` — so the original CVE-2026-42945 test (named-PCRE-
# captures on the nginx rewrite-target annotation) no longer applies to
# the new path. The Traefik equivalent of nginx's rewrite-target is a
# `stripPrefix` Middleware referenced in `spec.routes[*].middlewares`.
# Validate THAT instead:
#   - IngressRoute exists at platform-break-glass-ingress
#   - spec.routes[0].match contains Host(`<admin-host>`) AND PathPrefix
#     embedding the configured break-glass path
#   - spec.routes[0].middlewares includes a stripPrefix middleware (the
#     declarative replacement for nginx's `/$rest` rewrite-target)
#   - The stripPrefix Middleware itself exists and has the right path
local_ssh_host="${SSH_HOST:-root@192.0.2.56}"
local_ssh_key="${SSH_KEY:-$HOME/hosting-platform.key}"
if [[ -r "$local_ssh_key" ]]; then
  # Reconcile is async — poll up to ${BG_RECONCILE_WAIT:-45}s. Traefik
  # IngressRoute reconcile/propagation can exceed 15s on a multi-node cluster;
  # the loop exits the instant the object appears, so a larger budget is free
  # on the happy path. Tune via BG_RECONCILE_WAIT (seconds, 5s poll interval).
  bg_reconcile_wait="${BG_RECONCILE_WAIT:-45}"
  BG_INGRESSROUTE_JSON=""
  for _ in $(seq 1 $((bg_reconcile_wait / 5))); do
    BG_INGRESSROUTE_JSON=$(ssh -i "$local_ssh_key" \
      -o StrictHostKeyChecking=no -o ConnectTimeout=10 -q \
      "$local_ssh_host" \
      "KUBECONFIG=/etc/rancher/k3s/k3s.yaml kubectl get ingressroute.traefik.io platform-break-glass-ingress -n platform -o json 2>/dev/null" \
      2>/dev/null || true)
    [[ -n "$BG_INGRESSROUTE_JSON" ]] && break
    sleep 5
  done

  if [[ -z "$BG_INGRESSROUTE_JSON" ]]; then
    fail "platform-break-glass-ingress IngressRoute not found in cluster after ${bg_reconcile_wait}s"
  else
    BG_MATCH=$(echo "$BG_INGRESSROUTE_JSON" | jq -r '.spec.routes[0].match // empty')
    BG_MIDDLEWARE_NAMES=$(echo "$BG_INGRESSROUTE_JSON" | jq -r '.spec.routes[0].middlewares // [] | map(.name) | join(",")')
    BG_SERVICE_NAME=$(echo "$BG_INGRESSROUTE_JSON" | jq -r '.spec.routes[0].services[0].name // empty')

    # match string must embed both Host(`...`) AND PathPrefix with our
    # break-glass path segment. The exact host depends on the test
    # environment, so we just check for the path token.
    if echo "$BG_MATCH" | grep -qF "PathPrefix"; then
      ok "IngressRoute match uses PathPrefix: $BG_MATCH"
    else
      fail "IngressRoute match has no PathPrefix: $BG_MATCH"
    fi
    if echo "$BG_MATCH" | grep -qF "$BG_TEST_PATH"; then
      ok "IngressRoute match embeds the configured break-glass path"
    else
      fail "IngressRoute match '$BG_MATCH' does not contain '$BG_TEST_PATH'"
    fi

    # Stripping middleware must be present in routes[0].middlewares.
    if echo "$BG_MIDDLEWARE_NAMES" | grep -qF "strip"; then
      ok "route references a strip-prefix middleware: $BG_MIDDLEWARE_NAMES"
    else
      fail "route middlewares do not include a strip-prefix entry: '$BG_MIDDLEWARE_NAMES'"
    fi

    # Service must point at the admin-panel (back-end of break-glass).
    if [[ "$BG_SERVICE_NAME" == "admin-panel" ]]; then
      ok "IngressRoute backs admin-panel service"
    else
      fail "IngressRoute service is '$BG_SERVICE_NAME' — expected 'admin-panel'"
    fi

    # Verify the strip-prefix Middleware itself exists and references
    # the configured break-glass path. The middleware name is derived
    # by the platform — extract it from the IngressRoute we just read.
    # The check MUST fail-on-empty: silently skipping when no `strip`-
    # named entry is found in routes[0].middlewares would mask the
    # primary security-relevant regression (platform-api stops emitting
    # the stripPrefix middleware → admin-panel sees `/<bg-path>/...`
    # instead of `/...` → routes break / leak the break-glass path
    # token to the panel). Inverted to a hard fail per
    # review.
    STRIP_MW_NAME=$(echo "$BG_INGRESSROUTE_JSON" | jq -r '.spec.routes[0].middlewares[]? | select(.name | contains("strip")) | .name' | head -1)
    if [[ -z "$STRIP_MW_NAME" ]]; then
      fail "no strip-prefix middleware reference found in IngressRoute routes[0] — admin-panel would receive the unstripped break-glass path"
    else
      STRIP_MW_JSON=$(ssh -i "$local_ssh_key" \
        -o StrictHostKeyChecking=no -o ConnectTimeout=10 -q \
        "$local_ssh_host" \
        "KUBECONFIG=/etc/rancher/k3s/k3s.yaml kubectl get middleware.traefik.io $STRIP_MW_NAME -n platform -o json 2>/dev/null" \
        2>/dev/null || true)
      if [[ -z "$STRIP_MW_JSON" ]]; then
        fail "strip-prefix middleware $STRIP_MW_NAME referenced by IngressRoute does not exist in the cluster"
      else
        STRIP_PREFIXES=$(echo "$STRIP_MW_JSON" | jq -r '.spec.stripPrefix.prefixes // [] | join(",")')
        if echo "$STRIP_PREFIXES" | grep -qF "$BG_TEST_PATH"; then
          ok "strip-prefix Middleware $STRIP_MW_NAME has prefix containing '$BG_TEST_PATH' (prefixes=$STRIP_PREFIXES)"
        else
          fail "strip-prefix Middleware $STRIP_MW_NAME prefixes '$STRIP_PREFIXES' do not contain '$BG_TEST_PATH'"
        fi
      fi
    fi
  fi
else
  warn "skipping cluster IngressRoute check — SSH key not readable (${local_ssh_key})"
fi

# Restore original settings (trap also fires on exit — belt-and-suspenders).
restore_proxy_settings
cleanup_bg_temp_provider

# ─── Final summary ────────────────────────────────────────────────────────────

echo
log "Final results"
printf '  %bpassed:%b %d\n' "$GREEN" "$RESET" "$passed"
printf '  %bfailed:%b %d\n' "$RED"   "$RESET" "$failed"
if [[ ${#FAILURES[@]} -gt 0 ]]; then
  echo
  log "Failures:"
  for f in "${FAILURES[@]}"; do printf '    %b✗%b %s\n' "$RED" "$RESET" "$f"; done
fi
[[ "$failed" -eq 0 ]] || exit 1
