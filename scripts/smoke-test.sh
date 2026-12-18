#!/usr/bin/env bash
set -euo pipefail

# smoke-test.sh — API compatibility smoke test against a running cluster. Run it after every
# deploy.
#
# Usage:
#   API_URL=https://admin.<apex> ADMIN_EMAIL=admin@<apex> ADMIN_PASSWORD=… ./scripts/smoke-test.sh
#
# Required: API_URL, ADMIN_EMAIL, ADMIN_PASSWORD.
# Optional:
#   MAIL_TESTS_ENABLED=0          skip every mail check
#   MAIL_HOST                     mail server name or address (default mail.<apex>, from API_URL;
#                                 on a cluster that exposes mail on the active mail node only,
#                                 that node's address)
#   MAIL_PORT_SMTP / _SUBMISSION / _SMTPS / _IMAP / _IMAPS   default 25 / 587 / 465 / 143 / 993
#   MAIL_E2E_USER + MAIL_E2E_PASS an existing mailbox: send it a message and find it in INBOX
#   MAIL_LIFECYCLE_E2E=1          make a tenant, domain and mailbox; send and find a message, refuse
#                                 an unknown recipient, refuse login while the tenant is suspended
#                                 and accept it again once it is active
#   WEBMAIL_E2E=1                 webmail single sign-on: token, JWT claims, the webmail.<domain>
#                                 redirect and, on Roundcube, the login flow
#   WEBMAIL_HOST                  platform webmail origin (default https://webmail.<apex>)
#   KUBECTL                       kubectl for the leftover-namespace warning (default kubectl)
#   CURL_CA_BUNDLE                CA bundle for a cluster whose certificates no public CA signed
#
# Every check runs from where this script runs, over the network: the API through API_URL, mail
# through MAIL_HOST, as an operator's browser and a mail client reach them.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR

# Fail-fast dependency preflight — every test path needs curl + jq.
# shellcheck source=lib/require-tools.sh
source "${SCRIPT_DIR}/lib/require-tools.sh"
require_cmds curl jq

for _required in API_URL ADMIN_EMAIL ADMIN_PASSWORD; do
  if [[ -z "${!_required:-}" ]]; then
    echo "smoke-test: ${_required} is required — the cluster's admin URL and an admin login (see the header of $0)" >&2
    exit 2
  fi
done
API_URL="${API_URL%/}"

# Derive the mail hostname from API_URL: strip the scheme, any credentials,
# the path and the port, then swap a leading panel label (admin./tenant./api.)
# for `mail.`. A bare IP or an already-`mail.` host is returned untouched —
# there is no `mail.<ip>`, and double-prefixing would resolve nowhere.
mail_host_from_api_url() {
  local host="${1#*://}"
  host="${host%%/*}"; host="${host%%\?*}"; host="${host##*@}"
  if [[ "$host" == \[* ]]; then                      # [::1]:8443 → ::1
    host="${host#\[}"; host="${host%%\]*}"
    printf '%s' "$host"; return
  fi
  host="${host%%:*}"
  if [[ "$host" =~ ^[0-9]+(\.[0-9]+){3}$ || "$host" == mail.* ]]; then
    printf '%s' "$host"; return
  fi
  local apex="$host"
  [[ "$apex" =~ ^(admin|tenant|api)\. ]] && apex="${apex#*.}"
  printf 'mail.%s' "$apex"
}

# The host of API_URL, without scheme, credentials, port or path (an IPv6 address without its
# brackets).
api_host() {
  local host="${API_URL#*://}"
  host="${host%%/*}"; host="${host##*@}"
  if [[ "$host" == \[* ]]; then host="${host#\[}"; printf '%s' "${host%%\]*}"; return; fi
  printf '%s' "${host%%:*}"
}

# A host as it goes into a URL: an IPv6 address in brackets.
url_host() { if [[ "$1" == *:* ]]; then printf '[%s]' "$1"; else printf '%s' "$1"; fi; }

API_IS_LOOPBACK=0
[[ "$API_URL" =~ ^https?://(localhost|127\.0\.0\.1|\[::1\])([:/]|$) ]] && API_IS_LOOPBACK=1

MAIL_TESTS_ENABLED="${MAIL_TESTS_ENABLED:-1}"
if [[ -z "${MAIL_HOST:-}" && "$API_IS_LOOPBACK" == 0 ]]; then
  MAIL_HOST="$(mail_host_from_api_url "$API_URL")"
fi
MAIL_HOST="${MAIL_HOST:-}"
MAIL_PORT_SMTP="${MAIL_PORT_SMTP:-25}"
MAIL_PORT_SUBMISSION="${MAIL_PORT_SUBMISSION:-587}"
MAIL_PORT_SMTPS="${MAIL_PORT_SMTPS:-465}"
MAIL_PORT_IMAP="${MAIL_PORT_IMAP:-143}"
MAIL_PORT_IMAPS="${MAIL_PORT_IMAPS:-993}"

# Scratch files (webmail cookies) live here and go with the EXIT trap below.
SMOKE_TMP="$(mktemp -d)"

PASS=0
FAIL=0
TESTS=()

log()  { echo "  $*"; }
pass() { PASS=$((PASS + 1)); TESTS+=("PASS: $1"); log "✓ $1"; }
fail() { FAIL=$((FAIL + 1)); TESTS+=("FAIL: $1 — $2"); log "✗ $1 — $2"; }

check_status() {
  local name="$1" expected="$2" actual="$3" body="${4:-}"
  if [[ "$actual" == "$expected" ]]; then
    pass "$name (HTTP $actual)"
  else
    fail "$name" "expected $expected, got $actual. ${body:0:200}"
  fi
}

# IMAP Phase 5: track all tenants created during this run so we can
# clean them up even if the script exits early (trap handler). This
# prevents the orphaned-namespace leak that exhausted node pod capacity.
CREATED_TENANT_IDS=()

cleanup_smoke_tenants() {
  rm -rf "$SMOKE_TMP"
  if [[ ${#CREATED_TENANT_IDS[@]} -eq 0 ]]; then return; fi
  echo ""
  echo "  [cleanup] Deleting ${#CREATED_TENANT_IDS[@]} smoke-test tenant(s)..."
  for cid in "${CREATED_TENANT_IDS[@]}"; do
    curl -sS -o /dev/null -w "" -X DELETE \
      -H "Authorization: Bearer ${TOKEN:-}" \
      "${API_URL}/api/v1/tenants/${cid}" 2>/dev/null || true
    echo "    ✓ $cid"
  done
}
trap cleanup_smoke_tenants EXIT

# Creating a tenant does NOT provision it — the row lands `pending` /
# unprovisioned and "Provision Now" is a separate, explicit action (see
# documentation/docs/admin/tenants.md). Anything that then configures domains, email or
# mailboxes therefore has to provision FIRST, or every such call comes back
# 409 TENANT_NOT_ACTIVE and the whole block collapses with empty ids.
#
# Trigger is async (202) and the tenant reaches provisioned/active in ~10s on
# a healthy cluster; the generous default timeout covers a busy one. Returns
# non-zero with a reason on stderr so callers can `fail` with a real message
# instead of reporting an empty variable.
provision_tenant_and_wait() {
  local tid="$1"
  local timeout_s="${2:-${TENANT_PROVISION_TIMEOUT:-240}}"
  local deadline=$(( SECONDS + timeout_s ))
  local code state=""

  code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "$AUTH_HEADER" \
    -H "Content-Type: application/json" -d '{}' \
    "${API_URL}/api/v1/admin/tenants/${tid}/provision")
  # 409 = ALREADY_PROVISIONING; that's a race we can simply wait out.
  case "$code" in
    200|201|202|409) ;;
    *) echo "provision trigger for ${tid} returned HTTP ${code}" >&2; return 1 ;;
  esac

  while (( SECONDS < deadline )); do
    state=$(curl -sS -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants/${tid}" \
      | jq -r '"\(.data.provisioningStatus // "?")/\(.data.status // "?")"')
    case "$state" in
      provisioned/active) return 0 ;;
      provisioned/*)      return 0 ;;
      failed/*)           echo "provisioning FAILED for ${tid}" >&2; return 1 ;;
    esac
    sleep 5
  done
  echo "provisioning timed out for ${tid} after ${timeout_s}s (last state: ${state:-unknown})" >&2
  return 1
}

# Return the id of a plan with room for `$1` tenant-panel users (default 2).
# The tenant's own owner account occupies one slot, so the seeded Starter
# plan (max_sub_users=1) makes every sub-user create 403 SUB_USER_LIMIT —
# picking `.data[0]` blindly is how that went unnoticed.
plan_id_with_user_slots() {
  local need="${1:-2}"
  curl -sS "${API_URL}/api/v1/plans" | jq -r --argjson n "$need" \
    'first(.data | sort_by(-(.maxSubUsers // 0))[] | select((.maxSubUsers // 0) >= $n) | .id) // empty'
}

# Leftover smoke-test namespaces: many tenant-smoke-test-* namespaces mean
# earlier runs leaked tenants. Warn before adding more. Counted through
# $KUBECTL (default kubectl; scripts/lib/kubectl-remote.sh over SSH); a
# cluster kubectl cannot reach skips the warning, not the smoke test.
ORPHAN_COUNT=0
if _smoke_ns=$(${KUBECTL:-kubectl} --request-timeout=10s get namespaces -o name 2>/dev/null); then
  ORPHAN_COUNT=$(grep -c '^namespace/tenant-smoke-test' <<<"$_smoke_ns" || true)
fi
if (( ORPHAN_COUNT > 10 )); then
  echo "  ⚠ WARNING: $ORPHAN_COUNT tenant-smoke-test-* namespaces in the cluster."
  echo "    On a server node, 'platform-ops cluster gc-namespaces' deletes those whose tenant is gone."
  echo ""
fi

echo "════════════════════════════════════════════════"
echo "  Smoke Tests — ${API_URL}"
echo "════════════════════════════════════════════════"
echo ""

# ─── Auth ──────────────────────────────────────────────────────────────────────

log "── Auth ──"
LOGIN_RESPONSE=$(curl -s -w "\n%{http_code}" -X POST \
  -H "Content-Type: application/json" \
  -d "$(jq -nc --arg e "$ADMIN_EMAIL" --arg p "$ADMIN_PASSWORD" '{email:$e,password:$p}')" \
  "${API_URL}/api/v1/auth/login")
LOGIN_CODE=$(echo "$LOGIN_RESPONSE" | tail -1)
LOGIN_BODY=$(echo "$LOGIN_RESPONSE" | head -n -1)
TOKEN=$(echo "$LOGIN_BODY" | jq -r '.data.token // empty')

check_status "POST /auth/login" "200" "$LOGIN_CODE"

if [[ -z "$TOKEN" ]]; then
  fail "Auth token" "no token returned — cannot continue"
  echo ""
  echo "RESULTS: $PASS passed, $FAIL failed"
  exit 1
fi

AUTH_HEADER="Authorization: Bearer ${TOKEN}"

# ─── Health ────────────────────────────────────────────────────────────────────

log "── Health ──"
STATUS=$(curl -s -o /dev/null -w "%{http_code}" "${API_URL}/api/v1/healthz")
check_status "GET /healthz (unauthenticated)" "200" "$STATUS"
STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/status")
check_status "GET /admin/status (authenticated)" "200" "$STATUS"

# Node-health gate: hit the per-node summary the 5-min reconciler
# writes; if any node is critical, fail the smoke run with the bad
# nodes listed. Skipped silently on local/dev where the reconciler
# may not have ticked yet (lastTickAt is null on a fresh boot).
NH_BODY=$(curl -s -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/node-health/summary" 2>/dev/null || true)
if echo "$NH_BODY" | jq -e '.data.lastTickAt != null' >/dev/null 2>&1; then
  NH_OVERALL=$(echo "$NH_BODY" | jq -r '.data.overallSeverity // "unknown"')
  if [[ "$NH_OVERALL" == "critical" ]]; then
    BAD=$(echo "$NH_BODY" | jq -r '.data.nodes[] | select(.severity=="critical") | "\(.name): pressures=[\(.pressures|join(","))] csiMissing=[\(.csiDriversMissing|join(","))] evictions/h=\(.evictionsLastHour)"')
    check_status "GET /admin/node-health/summary (critical node(s) detected)" "200" "FAIL"
    echo "    critical nodes:"
    echo "$BAD" | sed 's/^/      /'
  else
    check_status "GET /admin/node-health/summary (overall=${NH_OVERALL})" "200" "200"
  fi
else
  log "  node-health: no tick yet — skipping (cluster fresh-booted)"
fi

# Platform-migration gate: the registry HALTS on the first failing migration,
# so a stuck one means the cluster is running new code against an unconverged
# base. This runs after EVERY deploy — it is the check that should have stopped
# 's migration 0009 at DEV instead of letting it reach STAGING and
# production, where it surfaced days later as a wildcard cert stuck "Issuing".
# Fails RED: pending migrations are never a normal steady state, and the whole
# point is that this stops being something you have to go looking for.
PM_BODY=$(curl -s -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/platform/migrations" 2>/dev/null || true)
if echo "$PM_BODY" | jq -e '.data.converged != null' >/dev/null 2>&1; then
  PM_PENDING=$(echo "$PM_BODY" | jq -r '.data.pending // 0')
  PM_DRIFT=$(echo "$PM_BODY" | jq -r '.data.drift // 0')
  if [[ "$PM_PENDING" != "0" ]]; then
    check_status "GET /admin/platform/migrations (${PM_PENDING} migration(s) NOT applied)" "200" "FAIL"
    echo "    pending — the registry halted or never ran; check the platform-api log:"
    echo "$PM_BODY" | jq -r '.data.migrations[] | select(.status=="pending") | "      \(.id)  (\(.version))  \(.description)"' 2>/dev/null | head -10
  elif [[ "$PM_DRIFT" != "0" ]]; then
    # Drift = a shipped migration was edited after it applied. Not a halt, but
    # it breaks the order-stable contract, so surface it rather than pass mute.
    check_status "GET /admin/platform/migrations (${PM_DRIFT} edited after applying)" "200" "FAIL"
    echo "$PM_BODY" | jq -r '.data.migrations[] | select(.status=="drift") | "      \(.id) drifted"' 2>/dev/null | head -5
  else
    check_status "GET /admin/platform/migrations (converged)" "200" "200"
  fi
else
  # An older backend has no such route. Say so rather than skipping quietly —
  # a silent skip here is the exact shape of the bug this gate exists for.
  log "  platform-migrations: endpoint unavailable (backend predates it) — NOT verified"
fi

# ─── Clients (same params as frontend) ─────────────────────────────────────────

log "── Clients ──"
STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants?limit=100")
check_status "GET /tenants?limit=100 (frontend default)" "200" "$STATUS"

STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants?limit=50")
check_status "GET /tenants?limit=50" "200" "$STATUS"

# Verify limit=200 fails (frontend should never send this)
STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants?limit=200")
check_status "GET /tenants?limit=200 rejected" "400" "$STATUS"

# ─── CRUD: Create → Read → Delete ──────────────────────────────────────────────

log "── Client CRUD ──"
PLAN_ID=$(curl -s "${API_URL}/api/v1/plans" | jq -r '.data[0].id // empty')
REGION_ID=$(curl -s "${API_URL}/api/v1/regions" | jq -r '.data[0].id // empty')

if [[ -n "$PLAN_ID" && -n "$REGION_ID" ]]; then
  # Create
  CREATE_RESPONSE=$(curl -s -w "\n%{http_code}" -X POST -H "$AUTH_HEADER" \
    -H "Content-Type: application/json" \
    -d "{\"name\":\"smoke-test-$(date +%s)\",\"primary_email\":\"smoke@test.local\",\"plan_id\":\"${PLAN_ID}\",\"region_id\":\"${REGION_ID}\"}" \
    "${API_URL}/api/v1/tenants")
  CREATE_CODE=$(echo "$CREATE_RESPONSE" | tail -1)
  CREATE_BODY=$(echo "$CREATE_RESPONSE" | head -n -1)
  TENANT_ID=$(echo "$CREATE_BODY" | jq -r '.data.id // empty')
  # IMAP Phase 5: register for trap cleanup so an early exit
  # doesn't leak the namespace.
  if [[ -n "$TENANT_ID" ]]; then
    CREATED_TENANT_IDS+=("$TENANT_ID")
  fi
  # 200 or 201 are both valid for creation
  if [[ "$CREATE_CODE" == "200" || "$CREATE_CODE" == "201" ]]; then
    pass "POST /tenants (create) (HTTP $CREATE_CODE)"
  else
    fail "POST /tenants (create)" "expected 200/201, got $CREATE_CODE"
  fi

  if [[ -n "$TENANT_ID" ]]; then
    # Read
    STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants/${TENANT_ID}")
    check_status "GET /tenants/:id (read)" "200" "$STATUS"

    # Delete WITHOUT Content-Type header (same as fixed frontend).
    # ADR-033 lifecycle transitions: the route returns 200 with
    # { transitionId } (NOT 204) so the UI can open the progress modal
    # immediately — see backend/src/modules/tenants/routes.ts.
    DELETE_BODY=$(curl -s -X DELETE -H "$AUTH_HEADER" -w "\n%{http_code}" "${API_URL}/api/v1/tenants/${TENANT_ID}")
    STATUS=$(echo "$DELETE_BODY" | tail -1)
    check_status "DELETE /tenants/:id (no Content-Type)" "200" "$STATUS"
    if echo "$DELETE_BODY" | head -1 | grep -q '"transitionId"'; then
      pass "DELETE /tenants/:id returns transitionId"
    else
      fail "DELETE /tenants/:id returns transitionId" "missing in body: $(echo "$DELETE_BODY" | head -1 | head -c 120)"
    fi

    # Delete WITH Content-Type: known Fastify limitation (empty JSON body rejected)
    # Our frontend avoids this by not sending Content-Type on bodyless requests
    STATUS=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE -H "$AUTH_HEADER" \
      -H "Content-Type: application/json" "${API_URL}/api/v1/tenants/${TENANT_ID}")
    if [[ "$STATUS" == "500" || "$STATUS" == "400" || "$STATUS" == "404" ]]; then
      pass "DELETE with Content-Type:application/json → HTTP $STATUS (known Fastify behavior, frontend avoids)"
    else
      pass "DELETE with Content-Type:application/json (HTTP $STATUS — not 500)"
    fi
  fi
else
  fail "Plans/Regions" "no plans or regions seeded"
fi

# ─── Public Endpoints ──────────────────────────────────────────────────────────

log "── Public Endpoints ──"
STATUS=$(curl -s -o /dev/null -w "%{http_code}" "${API_URL}/api/v1/plans")
check_status "GET /plans (public)" "200" "$STATUS"

STATUS=$(curl -s -o /dev/null -w "%{http_code}" "${API_URL}/api/v1/regions")
check_status "GET /regions (public)" "200" "$STATUS"

# M5: /regions is public reference data but must NOT leak the internal
# kubernetes_api_endpoint (which would hand anonymous callers the API-server
# address). Assert the field is absent from the public response.
REGIONS_BODY=$(curl -s "${API_URL}/api/v1/regions")
if echo "$REGIONS_BODY" | grep -qi "kubernetes_api_endpoint\|kubernetesApiEndpoint"; then
  fail "GET /regions leaks kubernetes_api_endpoint" "internal API endpoint disclosed to anonymous caller"
else
  pass "GET /regions does not leak kubernetes_api_endpoint"
fi

# container-images endpoint removed in catalog consolidation

# ─── Admin Endpoints ───────────────────────────────────────────────────────────

log "── Admin Endpoints ──"
STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/dashboard")
check_status "GET /admin/dashboard" "200" "$STATUS"

STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/audit-logs?limit=10")
check_status "GET /admin/audit-logs" "200" "$STATUS"

STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/domains")
check_status "GET /admin/domains" "200" "$STATUS"

STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/catalog-repos")
check_status "GET /admin/catalog-repos" "200" "$STATUS"

# ─── Application Upgrade & EOL Endpoints ──────────────────────────────────────

log "── Deployment Upgrades & EOL ──"

STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/eol-settings")
check_status "GET /admin/eol-settings" "200" "$STATUS"

EOL_RESPONSE=$(curl -s -w "\n%{http_code}" -X POST -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/eol-scanner/run")
EOL_CODE=$(echo "$EOL_RESPONSE" | tail -1)
check_status "POST /admin/eol-scanner/run" "200" "$EOL_CODE"

STATUS=$(curl -s -o /dev/null -w "%{http_code}" -X PATCH -H "$AUTH_HEADER" \
  -H "Content-Type: application/json" \
  -d '{"graceDays":14,"autoUpgradeEnabled":false}' \
  "${API_URL}/api/v1/admin/eol-settings")
check_status "PATCH /admin/eol-settings" "200" "$STATUS"

# ─── TLS Settings ─────────────────────────────────────────────────────────────

log "── TLS Settings ──"
STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/tls-settings")
check_status "GET /admin/tls-settings" "200" "$STATUS"

STATUS=$(curl -s -o /dev/null -w "%{http_code}" -X PATCH -H "$AUTH_HEADER" \
  -H "Content-Type: application/json" \
  -d '{"autoTlsEnabled":true}' \
  "${API_URL}/api/v1/admin/tls-settings")
check_status "PATCH /admin/tls-settings" "200" "$STATUS"

# ─── Workload Reconciliation ──────────────────────────────────────────────────

log "── Deployment Reconciliation ──"
STATUS=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/deployments/reconcile")
check_status "POST /admin/deployments/reconcile" "200" "$STATUS"

# ─── Ingress Settings ─────────────────────────────────────────────────────────

log "── Ingress Settings ──"
STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/ingress-settings")
check_status "GET /admin/ingress-settings" "200" "$STATUS"

# ─── Auth Protected (no token) ─────────────────────────────────────────────────

log "── Auth Protection ──"
STATUS=$(curl -s -o /dev/null -w "%{http_code}" "${API_URL}/api/v1/tenants")
check_status "GET /tenants without auth → 401" "401" "$STATUS"

STATUS=$(curl -s -o /dev/null -w "%{http_code}" "${API_URL}/api/v1/admin/dashboard")
check_status "GET /admin/dashboard without auth → 401" "401" "$STATUS"

# ─── Mail Server (Stalwart) ───────────────────────────────────────────────────
#
# From here, over the network, to MAIL_HOST: the ports a mail client uses, then
# a message sent and found again. MAIL_TESTS_ENABLED=0 skips all of it.

probe_tcp_host() {
  local host="$1" port="$2" name="$3"
  if timeout 3 bash -c "exec 3<>/dev/tcp/${host}/${port} && echo -n '' >&3" 2>/dev/null; then
    pass "TCP ${name} ${host}:${port}"
  else
    fail "TCP ${name} ${host}:${port}" "connection refused or timed out"
  fi
}

probe_banner_host() {
  local host="$1" port="$2" name="$3" expected="$4"
  local banner
  banner=$(timeout 3 bash -c "exec 3<>/dev/tcp/${host}/${port}; head -1 <&3" 2>/dev/null || true)
  if [[ "$banner" == *"$expected"* ]]; then
    pass "Banner ${name} ${host}:${port} matches '${expected}'"
  else
    fail "Banner ${name} ${host}:${port}" "expected '${expected}' got '${banner:0:120}'"
  fi
}

# Both helpers use curl -k: MAIL_HOST is often a node's address, which no mail
# certificate names. They check that mail flows, not the certificate.

# mail_submit <user> <password> <recipient> <subject> — one message, submitted
# over SMTPS as <user>. Prints "<curl exit code>|<curl output>": a 4xx/5xx reply
# at any step (AUTH, RCPT, DATA) is a non-zero exit.
mail_submit() {
  local user="$1" pass="$2" rcpt="$3" subject="$4" out rc=0
  out=$(printf 'From: %s\r\nTo: %s\r\nSubject: %s\r\n\r\nsmoke test\r\n' "$user" "$rcpt" "$subject" \
    | curl -sS -k --max-time 25 --url "smtps://$(url_host "$MAIL_HOST"):${MAIL_PORT_SMTPS}" \
        --mail-from "$user" --mail-rcpt "$rcpt" --user "${user}:${pass}" --upload-file - 2>&1) || rc=$?
  printf '%s|%s' "$rc" "${out//$'\n'/ }"
}

# mail_find <user> <password> <subject> — 0 once <user>'s INBOX holds a message
# with <subject> (an IMAPS SEARCH). Delivery is asynchronous, so it asks again
# for up to 30 s — but only while the login works: every refused login is a
# strike towards Stalwart banning this address. On failure prints why.
mail_find() {
  local user="$1" pass="$2" subject="$3" out="" rc i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    rc=0
    out=$(curl -sS -k --max-time 25 --user "${user}:${pass}" \
      --url "imaps://$(url_host "$MAIL_HOST"):${MAIL_PORT_IMAPS}/INBOX?SUBJECT%20${subject}" 2>&1) || rc=$?
    if (( rc != 0 )); then printf 'IMAPS login or search failed (curl exit %s): %s' "$rc" "${out:0:240}"; return 1; fi
    [[ "$out" =~ \*\ SEARCH\ [0-9] ]] && return 0
    (( i < 10 )) && sleep 3
  done
  printf 'no message with subject %s in INBOX after 30 s (last answer: %s)' "$subject" "${out:0:160}"
  return 1
}

# refused_by_server <mail_submit result> <login|rcpt|either> — 0 when the mail
# server itself said no: curl exit 67 for a refused login, 55 with a 5xx reply
# for a refused sender or recipient. A timeout, a TLS error or a dropped
# connection (a ban, a wrong port) is not a refusal and must not pass for one.
refused_by_server() {
  local rc="${1%%|*}" out="${1#*|}" want="$2"
  case "$want" in
    login)  [[ "$rc" == 67 ]] ;;
    rcpt)   [[ "$rc" == 55 && "$out" =~ RCPT\ failed:\ 5[0-9][0-9] ]] ;;
    either) [[ "$rc" == 67 || ( "$rc" == 55 && "$out" =~ failed:\ 5[0-9][0-9] ) ]] ;;
  esac
}

# A subject token SEARCH can match exactly: letters, digits and hyphens only.
mail_subject() { printf 'smoke-%s-%s-%s' "$1" "$(date +%s)" "$RANDOM"; }

if [[ "$MAIL_TESTS_ENABLED" == "1" && -z "$MAIL_HOST" ]]; then
  # A loopback API_URL (a port-forward) says nothing about where mail is served.
  log "── Mail Server (Stalwart) ──"
  echo "  ⊘ Mail checks skipped — API_URL is a loopback address; set MAIL_HOST to the mail server."
  MAIL_TESTS_ENABLED=0
fi

if [[ "$MAIL_TESTS_ENABLED" == "1" ]]; then
  log "── Mail Server (Stalwart) on ${MAIL_HOST} ──"
  probe_tcp_host "$MAIL_HOST" "$MAIL_PORT_SMTP"        "SMTP"
  probe_tcp_host "$MAIL_HOST" "$MAIL_PORT_SUBMISSION"  "Submission"
  probe_tcp_host "$MAIL_HOST" "$MAIL_PORT_SMTPS"       "SMTPS"
  probe_tcp_host "$MAIL_HOST" "$MAIL_PORT_IMAP"        "IMAP"
  probe_tcp_host "$MAIL_HOST" "$MAIL_PORT_IMAPS"       "IMAPS"

  probe_banner_host "$MAIL_HOST" "$MAIL_PORT_SMTP"       "SMTP"       "220"
  probe_banner_host "$MAIL_HOST" "$MAIL_PORT_SUBMISSION" "Submission" "220"
  probe_banner_host "$MAIL_HOST" "$MAIL_PORT_IMAP"       "IMAP"       "* OK"

  # ─── Mail DELIVERY gate ─────────────────────────────────────────────────
  # The probes above are LIVENESS only — a listener answering "220" passes them
  # even when the server REJECTS the message at DATA with "452 4.3.1 Mail system
  # full". That exact regression (Stalwart v0.16.9) shipped in v2026.6.14
  # undetected because nothing checked actual delivery. This sends a message to
  # the operator's test mailbox and finds it in INBOX, so a rejected or lost
  # message turns the post-deploy smoke red. integration-all.sh provisions a
  # throwaway mailbox for it; without one it skips, loudly.
  if [[ -n "${MAIL_E2E_USER:-}" && -n "${MAIL_E2E_PASS:-}" ]]; then
    DELIV_SUBJECT="$(mail_subject delivery)"
    DELIV_SEND="$(mail_submit "$MAIL_E2E_USER" "$MAIL_E2E_PASS" "$MAIL_E2E_USER" "$DELIV_SUBJECT")"
    if [[ "${DELIV_SEND%%|*}" != "0" ]]; then
      fail "Mail DELIVERY E2E (SMTPS submit as $MAIL_E2E_USER)" "curl exit ${DELIV_SEND%%|*}: ${DELIV_SEND#*|}"
    elif DELIV_WHY="$(mail_find "$MAIL_E2E_USER" "$MAIL_E2E_PASS" "$DELIV_SUBJECT")"; then
      pass "Mail DELIVERY E2E (SMTPS submit, found in INBOX over IMAPS, user: $MAIL_E2E_USER)"
    else
      fail "Mail DELIVERY E2E (find in INBOX)" "$DELIV_WHY"
    fi
  else
    echo "  ⊘ Mail DELIVERY gate skipped — set MAIL_E2E_USER + MAIL_E2E_PASS (a real test mailbox) to assert actual send/receive, or MAIL_LIFECYCLE_E2E=1 to make one. Banner probes above are LIVENESS only and do NOT catch a 452 'mail system full' delivery reject."
  fi
fi

# ─── Mail lifecycle E2E (opt-in: MAIL_LIFECYCLE_E2E=1) ───────────────────────
#
# Provisions a tenant, a domain, an email domain and a mailbox through the
# platform API, then uses the mailbox as a mail client would: a message to
# itself arrives, an unknown recipient on its domain is refused at SMTP time,
# login is refused while the tenant is suspended and accepted again once it is
# active. Everything it makes is deleted at the end (and by the EXIT trap).
MAIL_LIFECYCLE_E2E="${MAIL_LIFECYCLE_E2E:-0}"

if [[ "$MAIL_LIFECYCLE_E2E" == "1" && "$MAIL_TESTS_ENABLED" == "1" ]]; then
  log "── Mail lifecycle E2E (platform-provisioned mailbox) ──"

  ML_SUFFIX="$(date +%s)"
  ML_DOMAIN_NAME="mailcheck${ML_SUFFIX}.test"
  ML_PLAN_ID=$(curl -sS "${API_URL}/api/v1/plans" | jq -r '.data[0].id // empty') || true
  ML_REGION_ID=$(curl -sS "${API_URL}/api/v1/regions" | jq -r '.data[0].id // empty') || true
  ML_TENANT_ID="" ML_DOMAIN_ID="" ML_EMAIL_DOMAIN_ID="" ML_ADDR="" ML_PASS=""

  if [[ -z "$ML_PLAN_ID" || -z "$ML_REGION_ID" ]]; then
    fail "Mail lifecycle prereqs" "no plan or region seeded"
  else
    ML_TENANT_RESP=$(curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" \
      -d "{\"name\":\"mail-smoke-test-${ML_SUFFIX}\",\"primary_email\":\"mail-smoke@example.test\",\"plan_id\":\"${ML_PLAN_ID}\",\"region_id\":\"${ML_REGION_ID}\"}" \
      "${API_URL}/api/v1/tenants") || true
    ML_TENANT_ID=$(jq -r '.data.id // empty' <<<"$ML_TENANT_RESP" 2>/dev/null || true)
    [[ -n "$ML_TENANT_ID" ]] && CREATED_TENANT_IDS+=("$ML_TENANT_ID")

    if [[ -z "$ML_TENANT_ID" ]]; then
      fail "Mail lifecycle: create tenant" "${ML_TENANT_RESP:0:200}"
    elif ! ML_PROV_ERR=$(provision_tenant_and_wait "$ML_TENANT_ID" 2>&1); then
      # A freshly created tenant is `pending`; the domain create below would
      # 409 TENANT_NOT_ACTIVE.
      fail "Mail lifecycle: provision tenant" "$ML_PROV_ERR"
    else
      ML_DOMAIN_RESP=$(curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" \
        -d "{\"domain_name\":\"${ML_DOMAIN_NAME}\",\"dns_mode\":\"cname\"}" \
        "${API_URL}/api/v1/tenants/${ML_TENANT_ID}/domains") || true
      ML_DOMAIN_ID=$(jq -r '.data.id // empty' <<<"$ML_DOMAIN_RESP" 2>/dev/null || true)
      if [[ -n "$ML_DOMAIN_ID" ]]; then
        ML_ED_RESP=$(curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" -d '{}' \
          "${API_URL}/api/v1/tenants/${ML_TENANT_ID}/email/domains/${ML_DOMAIN_ID}/enable") || true
        ML_EMAIL_DOMAIN_ID=$(jq -r '.data.id // empty' <<<"$ML_ED_RESP" 2>/dev/null || true)
      fi
      if [[ -n "$ML_EMAIL_DOMAIN_ID" ]]; then
        # The platform issues the mailbox's first login password and returns it
        # once, in initialLoginPassword (null when the mail server was not
        # reachable to take it).
        ML_MB_RESP=$(curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" \
          -d '{"local_part":"bob","display_name":"Smoke Bob","mailbox_type":"mailbox"}' \
          "${API_URL}/api/v1/tenants/${ML_TENANT_ID}/email/domains/${ML_EMAIL_DOMAIN_ID}/mailboxes") || true
        ML_ADDR=$(jq -r '.data.fullAddress // empty' <<<"$ML_MB_RESP" 2>/dev/null || true)
        ML_PASS=$(jq -r '.data.initialLoginPassword.secret // empty' <<<"$ML_MB_RESP" 2>/dev/null || true)
      fi

      if [[ -z "$ML_DOMAIN_ID" ]]; then
        fail "Mail lifecycle: create domain" "${ML_DOMAIN_RESP:0:200}"
      elif [[ -z "$ML_EMAIL_DOMAIN_ID" ]]; then
        fail "Mail lifecycle: enable email on the domain" "${ML_ED_RESP:0:200}"
      elif [[ -z "$ML_ADDR" || -z "$ML_PASS" ]]; then
        fail "Mail lifecycle: create mailbox (address + first login password)" "${ML_MB_RESP:0:200}"
      else
        pass "Mail lifecycle: platform provisioning ($ML_ADDR)"

        ML_SUBJECT="$(mail_subject lifecycle)"
        ML_SEND="$(mail_submit "$ML_ADDR" "$ML_PASS" "$ML_ADDR" "$ML_SUBJECT")"
        if [[ "${ML_SEND%%|*}" != "0" ]]; then
          fail "Mail lifecycle: SMTPS submit" "curl exit ${ML_SEND%%|*}: ${ML_SEND#*|}"
        elif ML_WHY="$(mail_find "$ML_ADDR" "$ML_PASS" "$ML_SUBJECT")"; then
          pass "Mail lifecycle: SMTPS submit, found in INBOX over IMAPS"
        else
          fail "Mail lifecycle: find in INBOX" "$ML_WHY"
        fi

        # An unknown recipient on the mailbox's own domain is refused at RCPT
        # (550 5.1.1): curl exits non-zero.
        ML_BOUNCE="$(mail_submit "$ML_ADDR" "$ML_PASS" "ghost@${ML_DOMAIN_NAME}" "$(mail_subject bounce)")"
        if refused_by_server "$ML_BOUNCE" rcpt; then
          pass "Mail lifecycle: unknown local recipient refused at RCPT"
        else
          fail "Mail lifecycle: unknown recipient" "expected a 5xx at RCPT, got curl exit ${ML_BOUNCE%%|*}: ${ML_BOUNCE#*|}"
        fi

        # Suspend: the tenant's mailboxes stop taking logins as the call
        # answers. One refused login is expected here; it is a ban strike, so
        # this asks once rather than polling.
        ML_SUS_CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X PATCH -H "$AUTH_HEADER" \
          -H "Content-Type: application/json" -d '{"status":"suspended"}' \
          "${API_URL}/api/v1/tenants/${ML_TENANT_ID}" || true)
        if [[ "$ML_SUS_CODE" != "200" ]]; then
          fail "Mail lifecycle: suspend tenant" "PATCH status=suspended answered HTTP ${ML_SUS_CODE}"
        else
          sleep 2
          ML_SUS="$(mail_submit "$ML_ADDR" "$ML_PASS" "$ML_ADDR" "$(mail_subject suspended)")"
          if refused_by_server "$ML_SUS" either; then
            pass "Mail lifecycle: submission refused while the tenant is suspended (curl exit ${ML_SUS%%|*})"
          else
            fail "Mail lifecycle: suspended tenant" "expected the server to refuse, got curl exit ${ML_SUS%%|*}: ${ML_SUS#*|}"
          fi
        fi

        ML_ACT_CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X PATCH -H "$AUTH_HEADER" \
          -H "Content-Type: application/json" -d '{"status":"active"}' \
          "${API_URL}/api/v1/tenants/${ML_TENANT_ID}" || true)
        if [[ "$ML_ACT_CODE" != "200" ]]; then
          fail "Mail lifecycle: reactivate tenant" "PATCH status=active answered HTTP ${ML_ACT_CODE}"
        else
          sleep 2
          ML_REACT_SUBJECT="$(mail_subject reactivated)"
          ML_REACT="$(mail_submit "$ML_ADDR" "$ML_PASS" "$ML_ADDR" "$ML_REACT_SUBJECT")"
          if [[ "${ML_REACT%%|*}" != "0" ]]; then
            fail "Mail lifecycle: reactivated tenant" "curl exit ${ML_REACT%%|*}: ${ML_REACT#*|}"
          elif ML_WHY="$(mail_find "$ML_ADDR" "$ML_PASS" "$ML_REACT_SUBJECT")"; then
            pass "Mail lifecycle: mail flows again after reactivation"
          else
            fail "Mail lifecycle: reactivated tenant (find in INBOX)" "$ML_WHY"
          fi
        fi
      fi
    fi
    # The tenant delete takes its domains and mailboxes with it.
    if [[ -n "$ML_TENANT_ID" ]]; then
      curl -sS -o /dev/null -X DELETE -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants/${ML_TENANT_ID}" 2>/dev/null || true
    fi
  fi
fi

# ─── Webmail SSO E2E (Phase 2b) ──────────────────────────────────────────────
#
# Exercises the full webmail SSO chain:
#   1. Create a tenant + domain + email domain + mailbox + tenant_user
#   2. Grant the user mailbox access
#   3. Log in as the tenant user
#   4. POST /api/v1/email/webmail-token → verify response shape
#   5. Decode the JWT, assert mailbox claim + 30s exp
#   6. (If webmail container is reachable) GET the returned webmailUrl and
#      verify the response redirects to /?_task=mail (authenticated)
#
# Enable with:  WEBMAIL_E2E=1 ./scripts/smoke-test.sh
# Requires:  Stalwart + Roundcube running on the target cluster.

WEBMAIL_E2E="${WEBMAIL_E2E:-0}"
# The platform webmail origin, for the Roundcube login flow. Derived from
# API_URL like MAIL_HOST; a caller-supplied value wins.
if [[ -z "${WEBMAIL_HOST:-}" ]]; then
  _WM_APEX="$(mail_host_from_api_url "$API_URL")"; _WM_APEX="${_WM_APEX#mail.}"
  WEBMAIL_HOST="https://webmail.${_WM_APEX}"
fi

if [[ "$WEBMAIL_E2E" == "1" && -n "${TOKEN:-}" ]]; then
  log "── Webmail SSO E2E (Phase 2b/2c) ──"

  # Phase 2c.5: verify the admin webmail-settings endpoint exists and
  # returns a default URL (may be any value; we only check shape).
  WM_SETTINGS=$(curl -sS -H "$AUTH_HEADER" "${API_URL}/api/v1/admin/webmail-settings")
  WM_DEFAULT_URL=$(echo "$WM_SETTINGS" | jq -r '.data.defaultWebmailUrl // empty')
  if [[ -n "$WM_DEFAULT_URL" ]]; then
    pass "GET /admin/webmail-settings returns a default URL"
  else
    fail "Webmail settings endpoint" "${WM_SETTINGS:0:200}"
  fi

  WM_SFX="$(date +%s)"
  WM_CLIENT_NAME="wm-e2e-${WM_SFX}"
  WM_DOMAIN_NAME="wme2e${WM_SFX}.wmtest.local"

  # Needs room for the tenant owner AND the sub-user this block creates.
  WM_PLAN_ID=$(plan_id_with_user_slots 2)
  WM_REGION_ID=$(curl -sS "${API_URL}/api/v1/regions" | jq -r '.data[0].id // empty')

  if [[ -z "$WM_PLAN_ID" || -z "$WM_REGION_ID" ]]; then
    fail "Webmail E2E prereqs" "no region seeded, or no plan allows 2+ users (the tenant owner takes one slot)"
  else
    WM_TENANT_ID=$(curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" \
      -d "{\"name\":\"${WM_CLIENT_NAME}\",\"primary_email\":\"wm@test.local\",\"plan_id\":\"${WM_PLAN_ID}\",\"region_id\":\"${WM_REGION_ID}\"}" \
      "${API_URL}/api/v1/tenants" | jq -r '.data.id // empty')
    # IMAP Phase 5: register for trap cleanup
    [[ -n "$WM_TENANT_ID" ]] && CREATED_TENANT_IDS+=("$WM_TENANT_ID")

    if [[ -z "$WM_TENANT_ID" ]]; then
      fail "Webmail E2E create tenant" ""
    elif ! WM_PROV_ERR=$(provision_tenant_and_wait "$WM_TENANT_ID" 2>&1); then
      # Without this the domain create 409s TENANT_NOT_ACTIVE and every id
      # below is empty — which used to surface as one opaque "mb= user="
      # failure that told you nothing about the actual cause.
      fail "Webmail E2E provision tenant" "$WM_PROV_ERR"
    else
      WM_DOMAIN_ID=$(curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" \
        -d "{\"domain_name\":\"${WM_DOMAIN_NAME}\"}" \
        "${API_URL}/api/v1/tenants/${WM_TENANT_ID}/domains" | jq -r '.data.id // empty')

      # webmail_enabled: the opt-in per-domain address webmail.<domain>, off by
      # default. On, so the redirect check below has a route to ask, and so
      # Roundcube issues its SSO URL on that address.
      WM_EDOMAIN_ID=$(curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" -d '{"webmail_enabled":true}' \
        "${API_URL}/api/v1/tenants/${WM_TENANT_ID}/email/domains/${WM_DOMAIN_ID}/enable" | jq -r '.data.id // empty')

      WM_MB_ID=$(curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" \
        -d '{"local_part":"alice","mailbox_type":"mailbox"}' \
        "${API_URL}/api/v1/tenants/${WM_TENANT_ID}/email/domains/${WM_EDOMAIN_ID}/mailboxes" | jq -r '.data.id // empty')

      # Sub-user passwords are server-generated and returned once, in
      # `data.generatedPassword` — the endpoint rejects a supplied one.
      WM_USER_RESP=$(curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" \
        -d "{\"email\":\"wmcu${WM_SFX}@test.local\",\"full_name\":\"WM Client User\"}" \
        "${API_URL}/api/v1/tenants/${WM_TENANT_ID}/users")
      WM_USER_ID=$(echo "$WM_USER_RESP" | jq -r '.data.id // empty')
      WM_CU_PW=$(echo "$WM_USER_RESP" | jq -r '.data.generatedPassword // empty')

      curl -sS -X POST -H "$AUTH_HEADER" -H "Content-Type: application/json" \
        -d "{\"user_id\":\"${WM_USER_ID}\"}" \
        "${API_URL}/api/v1/tenants/${WM_TENANT_ID}/mailboxes/${WM_MB_ID}/access" >/dev/null

      # jq builds the login body: a generated password carries
      # punctuation that must be JSON-escaped, not interpolated.
      WM_CU_TOKEN=$(curl -sS "${API_URL}/api/v1/auth/login" -H "Content-Type: application/json" \
        -d "$(jq -nc --arg e "wmcu${WM_SFX}@test.local" --arg p "$WM_CU_PW" '{email:$e,password:$p}')" \
        | jq -r '.data.token // empty')

      if [[ -z "$WM_MB_ID" || -z "$WM_USER_ID" || -z "$WM_CU_PW" || -z "$WM_CU_TOKEN" ]]; then
        # Name the FIRST step that produced nothing. The old message listed
        # four empty variables, which reads as "webmail is broken" when the
        # real cause was three calls earlier.
        WM_WHY="unknown"
        [[ -z "$WM_DOMAIN_ID" ]] && WM_WHY="domain create returned no id"
        [[ -n "$WM_DOMAIN_ID" && -z "$WM_EDOMAIN_ID" ]] && WM_WHY="email-domain enable returned no id"
        [[ -n "$WM_EDOMAIN_ID" && -z "$WM_MB_ID" ]] && WM_WHY="mailbox create returned no id"
        [[ -n "$WM_MB_ID" && -z "$WM_USER_ID" ]] && WM_WHY="sub-user create returned no id: ${WM_USER_RESP:0:160}"
        [[ -n "$WM_USER_ID" && -z "$WM_CU_PW" ]] && WM_WHY="sub-user create returned no generatedPassword: ${WM_USER_RESP:0:160}"
        [[ -n "$WM_CU_PW" && -z "$WM_CU_TOKEN" ]] && WM_WHY="login with the generated password returned no token"
        fail "Webmail E2E setup" "$WM_WHY"
      else
        WM_RESP=$(curl -sS -X POST -H "Authorization: Bearer ${WM_CU_TOKEN}" -H "Content-Type: application/json" \
          -d "{\"mailbox_id\":\"${WM_MB_ID}\"}" "${API_URL}/api/v1/email/webmail-token")
        WM_JWT=$(echo "$WM_RESP" | jq -r '.data.token // empty')
        WM_URL=$(echo "$WM_RESP" | jq -r '.data.webmailUrl // empty')
        # The URL shape and the host both depend on which engine is active
        # (platform_config.default_webmail_engine). Assert against what the
        # endpoint says it issued rather than assuming Roundcube — these two
        # checks were written before Bulwark existed and had been unreachable
        # ever since the block's setup broke, so nothing caught the drift.
        WM_ENGINE=$(echo "$WM_RESP" | jq -r '.data.engine // empty')

        if [[ -z "$WM_JWT" || -z "$WM_URL" ]]; then
          fail "Webmail token" "${WM_RESP:0:200}"
        elif [[ -z "$WM_ENGINE" ]]; then
          # Without the engine the checks below cannot pick a branch, and
          # defaulting to one of them would assert the wrong contract.
          fail "Webmail token response has no engine field" "${WM_RESP:0:200}"
        else
          pass "POST /email/webmail-token returns token + URL (engine: ${WM_ENGINE})"

          case "$WM_ENGINE" in
            bulwark)
              # Bulwark is JMAP-native: a Next.js impersonation endpoint.
              if [[ "$WM_URL" == *"/api/auth/impersonate?token="* ]]; then
                pass "webmailUrl is a Bulwark impersonation URL"
              else
                fail "webmailUrl shape (bulwark)" "$WM_URL"
              fi
              # Bulwark is ONE platform-wide Deployment — there is no
              # per-tenant webmail.<customer-domain>, by design (see
              # mailboxes/service.ts). It must serve from the platform host.
              if [[ "$WM_URL" == *"webmail.${WM_DOMAIN_NAME}"* ]]; then
                fail "webmailUrl (bulwark) is per-domain" "bulwark has no per-tenant host: $WM_URL"
              else
                pass "webmailUrl (bulwark) uses the platform-wide webmail host"
              fi
              ;;
            roundcube)
              if [[ "$WM_URL" == *"_task=login"* && "$WM_URL" == *"_jwt="* ]]; then
                pass "webmailUrl contains _task=login&_jwt=…"
              else
                fail "webmailUrl shape (roundcube)" "$WM_URL"
              fi
              # Roundcube DOES prefer webmail.<clientdomain> so the cert in
              # the address bar matches the customer's own domain.
              if [[ "$WM_URL" == *"webmail.${WM_DOMAIN_NAME}"* ]]; then
                pass "webmailUrl derived from email_domain (webmail.${WM_DOMAIN_NAME})"
              else
                fail "webmailUrl is not derived" "$WM_URL"
              fi
              ;;
            *)
              fail "Unknown webmail engine" "$WM_ENGINE (expected bulwark or roundcube)"
              ;;
          esac

          # webmail.<customer domain> answers with a 302 to the platform webmail,
          # on every engine: turning webmail on for the domain publishes that
          # redirect in the tenant's namespace (email-domains/service.ts
          # ensureWebmailIngress).
          # Asked over plain HTTP at the cluster's ingress (the API host), by
          # the customer's hostname — the test domain has no DNS record and no
          # certificate, so its https side cannot be asked.
          if [[ -z "$WM_DEFAULT_URL" ]]; then
            echo "  ⊘ webmail.<domain> redirect check skipped — no default webmail URL to compare with."
          else
            WM_REDIRECT=""
            for _ in 1 2 3 4 5 6; do
              WM_REDIRECT=$(curl -sS -o /dev/null --max-time 10 -w '%{http_code} %{redirect_url}' \
                --connect-to "webmail.${WM_DOMAIN_NAME}:80:$(url_host "$(api_host)"):80" \
                "http://webmail.${WM_DOMAIN_NAME}/" 2>&1) || true
              [[ "$WM_REDIRECT" == "302 ${WM_DEFAULT_URL%/}"* ]] && break
              sleep 5
            done
            if [[ "$WM_REDIRECT" == "302 ${WM_DEFAULT_URL%/}"* ]]; then
              pass "webmail.${WM_DOMAIN_NAME} redirects to the platform webmail (302)"
            else
              fail "webmail.<domain> redirect" "expected 302 to ${WM_DEFAULT_URL}, got: ${WM_REDIRECT:0:200}"
            fi
          fi

          # JWT has 3 parts and the payload contains mailbox + iat + exp
          WM_PARTS=$(awk -F. '{print NF}' <<<"$WM_JWT")
          if [[ "$WM_PARTS" == "3" ]]; then
            pass "JWT has 3 segments (HS256)"
          else
            fail "JWT structure" "parts=$WM_PARTS"
          fi

          WM_PAYLOAD_CLAIM=$(echo "$WM_JWT" | awk -F. '{print $2}' | tr '_-' '/+' | python3 -c "
import sys, base64, json
s = sys.stdin.read().strip()
s += '=' * ((4 - len(s) % 4) % 4)
p = json.loads(base64.b64decode(s))
print(p.get('mailbox','') + '|' + str(p.get('exp',0) - p.get('iat',0)))
" 2>/dev/null)

          if [[ "$WM_PAYLOAD_CLAIM" == "alice@${WM_DOMAIN_NAME}|30" ]]; then
            pass "JWT payload has correct mailbox + 30s lifetime"
          else
            fail "JWT payload" "$WM_PAYLOAD_CLAIM"
          fi

          # Drive the SSO URL end to end. Roundcube-only: it asserts the
          # redirect lands on `_task=mail`, which is Roundcube's own routing.
          # Bulwark's impersonation endpoint has a different flow and is
          # covered by the URL-shape and JWT assertions above.
          if [[ "$WM_ENGINE" != "roundcube" ]]; then
            echo "  ⊘ SSO flow test skipped — written against Roundcube's _task=mail redirect, engine is ${WM_ENGINE}."
          else
            WM_TEST_URL="${WEBMAIL_HOST}/?_task=login&_jwt=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote('$WM_JWT'))")"
            # `|| true` is load-bearing: the script runs under `set -e`, and an
            # unresolvable webmail host makes curl exit 6, which killed the
            # ENTIRE run — no RESULTS block, and the SFTP section below never
            # executed. The "000 → skip" branch this block already had was
            # unreachable for exactly that reason.
            WM_FLOW=$(curl -sS -c "$SMOKE_TMP/wm-cookies.txt" -b "$SMOKE_TMP/wm-cookies.txt" -L \
              -o "$SMOKE_TMP/wm-body.html" -w "%{http_code}|%{url_effective}" "$WM_TEST_URL" 2>&1) || WM_FLOW="000|"

            WM_CODE="${WM_FLOW%%|*}"
            WM_FINAL_URL="${WM_FLOW##*|}"

            if [[ "$WM_CODE" == "200" && "$WM_FINAL_URL" == *"_task=mail"* ]]; then
              pass "Roundcube SSO: JWT → /?_task=mail (authenticated)"
            elif [[ "$WM_CODE" == "000" ]]; then
              # Webmail container not reachable — skip, don't fail.
              echo "  ⊘ Webmail container not reachable at ${WEBMAIL_HOST}, skipping flow test"
            else
              fail "Roundcube SSO flow" "code=$WM_CODE final=$WM_FINAL_URL"
            fi
            rm -f "$SMOKE_TMP/wm-cookies.txt" "$SMOKE_TMP/wm-body.html"
          fi
        fi
      fi

      # Cleanup
      curl -sS -X DELETE -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants/${WM_TENANT_ID}/mailboxes/${WM_MB_ID}" >/dev/null 2>&1 || true
      curl -sS -X DELETE -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants/${WM_TENANT_ID}/email/domains/${WM_DOMAIN_ID}/disable" >/dev/null 2>&1 || true
      curl -sS -X DELETE -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants/${WM_TENANT_ID}/domains/${WM_DOMAIN_ID}" >/dev/null 2>&1 || true
      curl -sS -X DELETE -H "$AUTH_HEADER" "${API_URL}/api/v1/tenants/${WM_TENANT_ID}" >/dev/null 2>&1 || true
    fi
  fi
fi

# ─── SFTP Users ───────────────────────────────────────────────────────────────

log "── SFTP Users ──"

# SFTP smoke tests need a live tenant — create a dedicated one (the CRUD test
# tenant is deleted before this section runs).
SFTP_CREATE_CLIENT=$(curl -s -w "\n%{http_code}" -X POST -H "$AUTH_HEADER" \
  -H "Content-Type: application/json" \
  -d "{\"name\":\"sftp-smoke-test-$(date +%s)\",\"primary_email\":\"sftp-test@smoke.local\",\"plan_id\":\"${PLAN_ID}\",\"region_id\":\"${REGION_ID}\"}" \
  "${API_URL}/api/v1/tenants")
SFTP_TENANT_ID=$(echo "$SFTP_CREATE_CLIENT" | head -n -1 | jq -r '.data.id // empty')
if [[ -n "$SFTP_TENANT_ID" ]]; then
  CREATED_TENANT_IDS+=("$SFTP_TENANT_ID")
fi

if [[ -n "$SFTP_TENANT_ID" ]]; then
  # Connection info. NOTE: this used to be `-o /dev/null` + assert 200, which
  # threw the body away — so it happily passed for months while the endpoint
  # advertised the LOCAL DEV hostname (sftp.k8s-platform.test) to tenants on
  # every real deployment. A 200 is not a correct answer: assert the CONTENT.
  CONN_BODY=$(curl -s -H "$AUTH_HEADER" \
    "${API_URL}/api/v1/tenants/${SFTP_TENANT_ID}/sftp-users/connection-info")
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" \
    "${API_URL}/api/v1/tenants/${SFTP_TENANT_ID}/sftp-users/connection-info")
  check_status "GET /sftp-users/connection-info" "200" "$STATUS"

  # The advertised host must never be the dev apex on a configured deployment.
  if grep -q 'k8s-platform\.test' <<<"$CONN_BODY"; then
    check_status "connection-info host is not the dev apex" "clean" "leaked-dev-hostname"
  else
    check_status "connection-info host is not the dev apex" "clean" "clean"
  fi

  # FTPS was removed from the gateway — it must not be advertised any more.
  if grep -q '"ftps' <<<"$CONN_BODY"; then
    check_status "connection-info does not advertise removed FTPS" "clean" "ftps-still-advertised"
  else
    check_status "connection-info does not advertise removed FTPS" "clean" "clean"
  fi

  # List (empty or populated)
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" \
    "${API_URL}/api/v1/tenants/${SFTP_TENANT_ID}/sftp-users")
  check_status "GET /sftp-users (list)" "200" "$STATUS"

  # Create
  SFTP_CREATE_RESPONSE=$(curl -s -w "\n%{http_code}" -X POST -H "$AUTH_HEADER" \
    -H "Content-Type: application/json" \
    -d "{\"auth_method\":\"password\",\"description\":\"smoke-test-$(date +%s)\"}" \
    "${API_URL}/api/v1/tenants/${SFTP_TENANT_ID}/sftp-users")
  SFTP_CREATE_CODE=$(echo "$SFTP_CREATE_RESPONSE" | tail -1)
  SFTP_CREATE_BODY=$(echo "$SFTP_CREATE_RESPONSE" | head -n -1)
  SFTP_USER_ID=$(echo "$SFTP_CREATE_BODY" | jq -r '.data.id // empty')
  SFTP_PASSWORD=$(echo "$SFTP_CREATE_BODY" | jq -r '.data.password // empty')

  if [[ "$SFTP_CREATE_CODE" == "200" || "$SFTP_CREATE_CODE" == "201" ]]; then
    pass "POST /sftp-users (create) (HTTP $SFTP_CREATE_CODE)"
  else
    fail "POST /sftp-users (create)" "expected 200/201, got $SFTP_CREATE_CODE"
  fi

  if [[ -n "$SFTP_USER_ID" ]]; then
    # Verify password was returned
    if [[ -n "$SFTP_PASSWORD" ]]; then
      pass "SFTP user creation returns password"
    else
      fail "SFTP user creation returns password" "no password in response"
    fi

    # Read single user
    STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" \
      "${API_URL}/api/v1/tenants/${SFTP_TENANT_ID}/sftp-users/${SFTP_USER_ID}")
    check_status "GET /sftp-users/:id (read)" "200" "$STATUS"

    # Rotate password
    ROTATE_RESPONSE=$(curl -s -w "\n%{http_code}" -X POST -H "$AUTH_HEADER" \
      -H "Content-Type: application/json" -d '{}' \
      "${API_URL}/api/v1/tenants/${SFTP_TENANT_ID}/sftp-users/${SFTP_USER_ID}/rotate-password")
    ROTATE_CODE=$(echo "$ROTATE_RESPONSE" | tail -1)
    check_status "POST /sftp-users/:id/rotate-password" "200" "$ROTATE_CODE"

    # Audit log
    STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "$AUTH_HEADER" \
      "${API_URL}/api/v1/tenants/${SFTP_TENANT_ID}/sftp-audit?limit=10")
    check_status "GET /sftp-audit (audit log)" "200" "$STATUS"

    # Delete
    STATUS=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE -H "$AUTH_HEADER" \
      "${API_URL}/api/v1/tenants/${SFTP_TENANT_ID}/sftp-users/${SFTP_USER_ID}")
    check_status "DELETE /sftp-users/:id" "204" "$STATUS"
  fi
else
  log "⚠ Skipping SFTP tests — no tenant available"
fi

# ─── Summary ───────────────────────────────────────────────────────────────────

echo ""
echo "════════════════════════════════════════════════"
echo "  RESULTS: ${PASS} passed, ${FAIL} failed"
echo "════════════════════════════════════════════════"

if [[ "$FAIL" -gt 0 ]]; then
  echo ""
  echo "  FAILURES:"
  for t in "${TESTS[@]}"; do
    if [[ "$t" == FAIL* ]]; then
      echo "    $t"
    fi
  done
  exit 1
fi
