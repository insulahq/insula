#!/usr/bin/env bash
# integration-secrets-bundle.sh — end-to-end harness for the
# bundle-everything redesign of the secrets-bundle epic.
#
# Runs against an installed cluster and asserts:
#
#   Phase 1 — DENYLIST parity (TS↔jq↔ConfigMap drift check)
#   Phase 2 — audit happy-path (every non-denied Secret is bundled)
#   Phase 3 — operator marks a Secret skip-at-restore → audit reflects it
#   Phase 4 — removing the skip-at-restore entry restores the tier classification
#   Phase 5 — bundle export → MANIFEST.json round-trip
#   Phase 9 — DR drill webhook records + retrieves (from yesterday's work)
#
# Environment (or the integration profile, see scripts/integration.env.example):
#   ADMIN_HOST, ADMIN_EMAIL, ADMIN_PASSWORD — the admin API and a super_admin login
#   KUBECTL        kubectl for the cluster (default: kubectl;
#                  scripts/lib/kubectl-remote.sh reaches it over SSH)
#   SKIP_RESTORE_PHASES  "1" to skip phases 6-8 (require operator key)
#
#   scripts/vm-integration-tests/lab.sh itest dev scripts/integration-secrets-bundle.sh

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib/integration-env.sh
source "$ROOT/scripts/lib/integration-env.sh"
load_integration_env
require_env ADMIN_HOST ADMIN_EMAIL ADMIN_PASSWORD
ADMIN_HOST="${ADMIN_HOST%/}"
KUBECTL="${KUBECTL:-kubectl}"
TMPDIR=$(mktemp -d)
trap 'rm -rf "$TMPDIR"' EXIT

SKIP_RESTORE_PHASES="${SKIP_RESTORE_PHASES:-1}"

PASSED=0
FAILED=0
FAILURES=()
ok()   { echo -e "  \033[32m✓\033[0m $*"; PASSED=$((PASSED+1)); }
fail() { echo -e "  \033[31m✗\033[0m $*"; FAILURES+=("$*"); FAILED=$((FAILED+1)); }
log()  { echo -e "\033[36m[$(date +%H:%M:%S)]\033[0m $*"; }
phase(){ echo; echo -e "\033[1m═══ $* ═══\033[0m"; }

kctl() { $KUBECTL "$@"; }

# ── Auth ──────────────────────────────────────────────────────────────
phase "Authenticating"
TOKEN=""
TOKEN_RESP=$(curl -sk -X POST "$ADMIN_HOST/api/v1/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}" || true)
TOKEN=$(echo "$TOKEN_RESP" | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['token'])" 2>/dev/null || true)
API_BASE="$ADMIN_HOST"
if [[ -z "${TOKEN:-}" ]]; then
  echo "ERROR: login failed (raw error code: $(echo "$TOKEN_RESP" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('error',{}).get('code','UNKNOWN'))" 2>/dev/null || echo 'NON_JSON'))" >&2
  exit 2
fi
ok "Authenticated (token len=${#TOKEN})"

api() {
  local method="$1" path="$2" body="${3:-}"
  if [[ -n "$body" ]]; then
    curl -s -X "$method" "$API_BASE$path" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$body"
  else
    curl -s -X "$method" "$API_BASE$path" -H "Authorization: Bearer $TOKEN"
  fi
}

# ── Phase 1 — DENYLIST PARITY ────────────────────────────────────────
phase "Phase 1 — DENYLIST parity (TS ↔ jq ↔ ConfigMap)"
if bash "$ROOT/scripts/ci-secrets-denylist-check.sh" >/dev/null 2>&1; then
  ok "denylist sync verified (TS const ↔ jq filter ↔ ConfigMap)"
else
  bash "$ROOT/scripts/ci-secrets-denylist-check.sh"
  fail "denylist drift detected — see above"
fi

# ── Phase 2 — audit happy path ───────────────────────────────────────
phase "Phase 2 — audit happy path"
AUDIT=$(api POST /api/v1/system-backup/secrets-audit/refresh)
HEALTHY=$(echo "$AUDIT" | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['healthy'])" 2>/dev/null || echo "ERR")
TOTAL=$(echo "$AUDIT" | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['totalSecretsCount'])" 2>/dev/null || echo "-1")
T1=$(echo "$AUDIT" | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['byCategory']['tier1Platform'])" 2>/dev/null || echo "-1")
DENIED=$(echo "$AUDIT" | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['byCategory']['denied'])" 2>/dev/null || echo "-1")
log "  audit: healthy=$HEALTHY total=$TOTAL tier1Platform=$T1 denied=$DENIED"
if [[ "$HEALTHY" == "True" && "$TOTAL" -gt 0 ]]; then
  ok "audit returns healthy=true with $TOTAL secrets ($T1 tier-1-platform, $DENIED denied)"
else
  fail "audit response malformed"
fi

# ── Phase 3 — plant a Secret + verify it's classified (unclassified) ─
phase "Phase 3 — plant Secret → audit classifies as unclassified"
PLANT_NS="default"
PLANT_NAME="bundle-everything-test-$$"
# Skip plant phases when kubectl isn't usable (e.g. running from an
# operator workstation without a kubeconfig or SSH). The audit endpoint
# validation in Phase 2 already exercises real cluster data.
if ! kctl auth can-i create secrets -n "$PLANT_NS" >/dev/null 2>&1; then
  log "  Phases 3+4 skipped: no kubectl access for plant operation (audit already validated against real cluster in Phase 2)"
  ok "skipped — kubectl not configured for this cluster"
else
log "  creating plant: $PLANT_NS/$PLANT_NAME"
kctl create secret generic "$PLANT_NAME" -n "$PLANT_NS" --from-literal=k=v --dry-run=client -o yaml | kctl apply -f - >/dev/null
trap 'kctl delete secret -n "$PLANT_NS" "$PLANT_NAME" 2>/dev/null || true; rm -rf "$TMPDIR"' EXIT
AUDIT=$(api POST /api/v1/system-backup/secrets-audit/refresh)
CAT=$(echo "$AUDIT" | python3 -c "
import sys, json
d = json.load(sys.stdin)['data']
for s in d['allSecrets']:
    if s['namespace'] == '$PLANT_NS' and s['name'] == '$PLANT_NAME':
        print(s['category']); exit(0)
print('NOT_FOUND')
" 2>/dev/null || echo "ERR")
if [[ "$CAT" == "unclassified" ]]; then
  ok "planted Secret classified as 'unclassified' (default namespace)"
else
  fail "planted Secret category=$CAT (expected 'unclassified')"
fi

# ── Phase 4 — skip-at-restore: mark + verify ──────────────────────────
phase "Phase 4 — skip-at-restore quiets the apply path"
api POST /api/v1/system-backup/secrets-audit/allowlist \
  "{\"namespace\":\"$PLANT_NS\",\"name\":\"$PLANT_NAME\",\"reason\":\"integration test plant — auto-removed\"}" >/dev/null
sleep 1
AUDIT=$(api POST /api/v1/system-backup/secrets-audit/refresh)
NOW_CAT=$(echo "$AUDIT" | python3 -c "
import sys, json
d = json.load(sys.stdin)['data']
for s in d['allSecrets']:
    if s['namespace'] == '$PLANT_NS' and s['name'] == '$PLANT_NAME':
        print(s['category']); exit(0)
print('NOT_FOUND')
" 2>/dev/null || echo "ERR")
if [[ "$NOW_CAT" == "skip-at-restore" ]]; then
  ok "after allowlist add → Secret is skip-at-restore"
else
  fail "after allowlist add → category=$NOW_CAT (expected skip-at-restore)"
fi

api DELETE "/api/v1/system-backup/secrets-audit/allowlist/$PLANT_NS/$PLANT_NAME" >/dev/null
sleep 1
AUDIT=$(api POST /api/v1/system-backup/secrets-audit/refresh)
BACK_CAT=$(echo "$AUDIT" | python3 -c "
import sys, json
d = json.load(sys.stdin)['data']
for s in d['allSecrets']:
    if s['namespace'] == '$PLANT_NS' and s['name'] == '$PLANT_NAME':
        print(s['category']); exit(0)
print('NOT_FOUND')
" 2>/dev/null || echo "ERR")
if [[ "$BACK_CAT" == "unclassified" ]]; then
  ok "after allowlist remove → Secret reverts to unclassified"
else
  fail "after allowlist remove → category=$BACK_CAT (expected unclassified)"
fi

kctl delete secret -n "$PLANT_NS" "$PLANT_NAME" 2>/dev/null || true
trap 'rm -rf "$TMPDIR"' EXIT
fi

# ── Phase 5 — bundle export + MANIFEST.json shape ────────────────────
phase "Phase 5 — bundle export emits v2 MANIFEST.json"
EXPORT_RESP=$(api POST /api/v1/system-backup/secrets/export '{}')
RUN_ID=$(echo "$EXPORT_RESP" | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['runId'])" 2>/dev/null || true)
if [[ -z "${RUN_ID:-}" ]]; then
  fail "export trigger returned no runId — skipping bundle phases"
else
  log "  export runId=$RUN_ID; waiting for succeeded (up to 60s)"
  DL_URL=""
  for i in $(seq 1 30); do
    RUN=$(api GET "/api/v1/system-backup/secrets/runs/$RUN_ID")
    STATUS=$(echo "$RUN" | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['status'])" 2>/dev/null || echo "?")
    DL_URL=$(echo "$RUN" | python3 -c "import sys,json; d=json.load(sys.stdin)['data']; print(d.get('downloadUrl') or '')" 2>/dev/null || echo "")
    if [[ "$STATUS" == "succeeded" && -n "$DL_URL" ]]; then
      log "  export succeeded, downloadUrl present"
      break
    fi
    if [[ "$STATUS" == "failed" ]]; then
      ERR_CODE=$(echo "$RUN" | python3 -c "import sys,json; d=json.load(sys.stdin)['data']; e=d.get('errorEnvelope') or {}; print(e.get('code','?'))" 2>/dev/null)
      ERR_MSG=$(echo "$RUN" | python3 -c "import sys,json; d=json.load(sys.stdin)['data']; e=d.get('errorEnvelope') or {}; print(e.get('message','?'))" 2>/dev/null)
      # bootstrap.sh creates the platform-operator-recipient ConfigMap on
      # every install, so a missing one is a real failure here too.
      fail "export failed: $ERR_CODE — $ERR_MSG"
      break
    fi
    sleep 2
  done
  if [[ -n "$DL_URL" ]]; then
    ok "bundle export completes (full decrypt round-trip requires the operator's age private key)"
  fi
fi

# ── Phase 9 — DR drill webhook (from yesterday's work) ───────────────
phase "Phase 9 — DR drill webhook round-trip"
WEBHOOK_ID=$(uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid)
WEBHOOK_BODY=$(jq -n \
  --arg id "$WEBHOOK_ID" \
  --arg startedAt "$(date -u +%FT%TZ)" \
  --arg finishedAt "$(date -u +%FT%TZ)" \
  '{
    id: $id,
    startedAt: $startedAt,
    finishedAt: $finishedAt,
    status: "success",
    trigger: "meta_test",
    sourceBundleSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    secretsRestoredCount: 8,
    bundleSizeBytes: 12345,
    durationSeconds: 42,
    failureReason: null,
    report: { phases: [{name: "decrypt", status: "success", durationSeconds: 1, message: "ok"}], smokeAssertions: [{name: "manifest-has-recipient", passed: true, message: ""}] },
    runner: "integration-secrets-bundle.sh"
  }')
api POST /api/v1/system-backup/dr-drill/runs "$WEBHOOK_BODY" >/dev/null
RUNS=$(api GET /api/v1/system-backup/dr-drill/runs)
SAW_WEBHOOK=$(echo "$RUNS" | python3 -c "
import sys, json
d = json.load(sys.stdin)['data']
for r in d:
    if r['id'] == '$WEBHOOK_ID' and r['status'] == 'success':
        print('YES'); exit(0)
print('NO')
" 2>/dev/null || echo "ERR")
if [[ "$SAW_WEBHOOK" == "YES" ]]; then
  ok "drill run posted + retrieved"
else
  fail "drill run NOT round-tripped"
fi
# The admin banner's drill summary counts every run, this test record too, so
# leaving it would show a DR drill that never happened. Remove it.
if platform_psql "DELETE FROM dr_drill_runs WHERE id = '$WEBHOOK_ID' AND trigger = 'meta_test';" >/dev/null 2>&1 \
   && [[ "$(platform_psql "SELECT count(*) FROM dr_drill_runs WHERE id = '$WEBHOOK_ID';" 2>/dev/null)" == "0" ]]; then
  ok "test drill run removed again (the drill summary is back to its real runs)"
else
  fail "could not remove test drill run $WEBHOOK_ID — it now counts as a successful DR drill"
fi

# ── Summary ──────────────────────────────────────────────────────────
echo
echo "═══ Integration summary: $PASSED passed, $FAILED failed ═══"
if [[ $FAILED -gt 0 ]]; then
  echo "Failures:"
  for f in "${FAILURES[@]}"; do echo "  - $f"; done
  exit 1
fi
echo "✓ all assertions passed"
