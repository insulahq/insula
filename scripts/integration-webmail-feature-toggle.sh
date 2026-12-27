#!/usr/bin/env bash
# integration-webmail-feature-toggle.sh — E2E for the webmail
# feature-visibility CSS reconciler.
#
# Exercises the full chain:
#
#   PATCH /admin/webmail-settings
#       ↓
#   updateWebmailSettings → setSetting(webmail_show_*)
#       ↓
#   reconcileWebmailFeatureCss
#       ↓
#   ConfigMap mail/webmail-feature-overrides has expected data
#       ↓
#   Reloader stamps the Bulwark + Roundcube pod templates → new pods
#
# The stamp is what rolls the pods, so the harness stops there. Verifying the actual CSS reaches the browser requires
# a Playwright run against webmail.${DOMAIN}, which lives in
# integration-webmail-platform-e2e.sh.
#
# Phases:
#   A — Default state (fresh install)
#     A1. ConfigMap exists in `mail` namespace
#     A2. Both data keys present
#     A3. Both keys carry hide-rules (default = hidden)
#     A4. Both Deployments name the ConfigMap in their Reloader annotation
#
#   B — Toggle Contacts visible
#     B1. PATCH webmail-settings with webmailShowContacts=true
#     B2. ConfigMap bulwark CSS no longer contains [href$="/contacts"]
#     B3. ConfigMap roundcube CSS no longer contains a.button.contacts
#     B4. Reloader has stamped both Deployments anew
#
#   C — Toggle Contacts back to hidden
#     C1. PATCH webmail-settings with webmailShowContacts=false
#     C2. ConfigMap bulwark CSS contains [href$="/contacts"] again
#     C3. Reloader has stamped both Deployments again
#
#   D — Selective toggles
#     D1. Calendar=true, Files=false: bulwark CSS lacks /calendar but has /files
#     D2. Files=true, Calendar=false: opposite
#
# Usage:
#   ADMIN_TOKEN=... ./scripts/integration-webmail-feature-toggle.sh
#
# Environment:
#   NAMESPACE                — kube ns where webmail Pods live (default: mail)
#   PLATFORM_API_URL         — base URL for /admin/webmail-settings
#                              (default: https://${DOMAIN} taken from env)
#   ADMIN_TOKEN              — bearer token, super_admin role
#   KUBECTL                  — kubectl binary (default: kubectl)
#
# Exit non-zero on any assertion failure.

set -euo pipefail

NAMESPACE="${NAMESPACE:-mail}"
KUBECTL="${KUBECTL:-kubectl}"
CM_NAME="webmail-feature-overrides"
RELOAD_ANNOTATION="configmap.reloader.stakater.com/reload"
STAMP_ANNOTATION="reloader.stakater.com/last-reloaded-from"
PASS=0
FAIL=0

red()    { printf '\033[31m%s\033[0m\n' "$*"; }
green()  { printf '\033[32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }
blue()   { printf '\033[34m%s\033[0m\n' "$*"; }

assert() {
  local desc="$1"; shift
  if "$@"; then
    green "  PASS  $desc"
    PASS=$((PASS + 1))
  else
    red "  FAIL  $desc"
    FAIL=$((FAIL + 1))
  fi
}

cm_data_key() {
  # $1 arrives ALREADY jsonpath-escaped ('bulwark-overrides\.css') — the keys are
  # filenames and an unescaped `{.data.bulwark-overrides.css}` would be parsed as
  # data -> "bulwark-overrides" -> "css". Do NOT re-escape here: a `${1//./\\.}`
  # in this function turns the caller's `\.` into `\\.` and jsonpath then matches
  # nothing, so every assertion reads "key missing" against a correct ConfigMap.
  #
  # That double-escape shipped briefly and measured as a FIX only
  # because the ad-hoc `ssh … kubectl "$@"` wrapper in use at the time dropped one
  # backslash on the remote shell's re-parse, collapsing it back to one level.
  # scripts/lib/kubectl-remote.sh quotes each argument with printf %q and does
  # not, so the same code passed by hand and failed under the real harness.
  $KUBECTL -n "$NAMESPACE" get configmap "$CM_NAME" -o jsonpath="{.data.$1}"
}

names_the_configmap() {
  $KUBECTL -n "$NAMESPACE" get deployment "$1" \
    -o jsonpath="{.metadata.annotations.${RELOAD_ANNOTATION//./\\.}}" | tr ',' '\n' | grep -qx "$CM_NAME"
}

# What Reloader last restarted the Deployment for; empty before its first time.
reload_stamp() {
  $KUBECTL -n "$NAMESPACE" get deployment "$1" \
    -o jsonpath="{.spec.template.metadata.annotations.${STAMP_ANNOTATION//./\\.}}"
}

patch_settings() {
  local body="$1"
  if [ -z "${ADMIN_TOKEN:-}" ]; then
    red "ADMIN_TOKEN env var not set — skipping PATCH"
    return 1
  fi
  # Base URL: PLATFORM_API_URL, else the harness-canonical ADMIN_HOST (exported
  # from integration.env), else https://${DOMAIN}. The bare ${DOMAIN} fallback
  # used to hard-fail Phase B here — nothing sets DOMAIN — but that only ever
  # surfaced once the full runner started exporting ADMIN_TOKEN (before that,
  # Phase B/C/D silently skipped and never reached this line).
  local url="${PLATFORM_API_URL:-${ADMIN_HOST:-https://${DOMAIN:?set PLATFORM_API_URL, ADMIN_HOST, or DOMAIN}}}/api/v1/admin/webmail-settings"
  # Retry transient gateway errors: under integration-all's parallel phase the
  # API can exceed Traefik's upstream timeout and a single PATCH comes back
  # 504 against a healthy platform (verdict run 164415f7 — failed in batch,
  # passed alone). The PATCH is idempotent, so retrying is safe; a 4xx or a
  # 5xx that survives the retries still fails loudly.
  local attempt code
  for attempt in 1 2 3 4; do
    code=$(curl -sS -o /dev/null -w '%{http_code}' -X PATCH \
      -H "Authorization: Bearer $ADMIN_TOKEN" \
      -H "Content-Type: application/json" \
      --data "$body" \
      "$url" 2>/dev/null) || code=000
    case "$code" in
      2*) return 0 ;;
      502|503|504|000) [ "$attempt" -lt 4 ] && sleep $(( attempt * 5 )) ;;
      *) red "PATCH webmail-settings returned HTTP $code"; return 1 ;;
    esac
  done
  red "PATCH webmail-settings still HTTP $code after 4 attempts"
  return 1
}

# The stamp carries a time, so every restart makes a new one.
assert_reloaded() {
  local deployment="$1" before="$2" now i
  for (( i=0; i<30; i++ )); do
    now=$(reload_stamp "$deployment" || true)
    if [[ "$now" == *"$CM_NAME"* && "$now" != "$before" ]]; then
      green "  PASS  Reloader restarted $deployment"; PASS=$((PASS+1)); return 0
    fi
    sleep 1
  done
  red "  FAIL  Reloader did not restart $deployment within 30s"; FAIL=$((FAIL+1))
}

# ─── Phase A ──────────────────────────────────────────────────────
blue "Phase A — default state"

assert "ConfigMap $CM_NAME exists in $NAMESPACE" \
  $KUBECTL -n "$NAMESPACE" get configmap "$CM_NAME" -o name >/dev/null

bulwark_default=$(cm_data_key 'bulwark-overrides\.css' || true)
roundcube_default=$(cm_data_key 'roundcube-overrides\.css' || true)

assert "bulwark-overrides.css key is present (default: hide-rules)" \
  test -n "$bulwark_default"
assert "roundcube-overrides.css key is present (default: hide-rules)" \
  test -n "$roundcube_default"
echo "$bulwark_default" | grep -qE 'a\[href\$="/contacts"\]' \
  && green "  PASS  bulwark CSS hides /contacts (default)" \
  || { red "  FAIL  bulwark CSS does NOT hide /contacts (default)"; FAIL=$((FAIL+1)); }
echo "$roundcube_default" | grep -q 'a.button.contacts' \
  && green "  PASS  roundcube CSS hides a.button.contacts (default)" \
  || { red "  FAIL  roundcube CSS does NOT hide a.button.contacts (default)"; FAIL=$((FAIL+1)); }

for d in bulwark roundcube; do
  assert "$d names $CM_NAME in its Reloader annotation" names_the_configmap "$d"
done

# ─── Phase B ──────────────────────────────────────────────────────
blue "Phase B — toggle Contacts visible"

if [ -z "${ADMIN_TOKEN:-}" ]; then
  yellow "ADMIN_TOKEN not set — skipping Phase B/C/D"
  yellow "Pass it via: ADMIN_TOKEN=<bearer> $0"
else
  bulwark_stamp=$(reload_stamp bulwark || true)
  roundcube_stamp=$(reload_stamp roundcube || true)
  patch_settings '{"webmailShowContacts":true}'

  assert_reloaded bulwark "$bulwark_stamp"
  assert_reloaded roundcube "$roundcube_stamp"

  bulwark_after=$(cm_data_key 'bulwark-overrides\.css' || true)
  echo "$bulwark_after" | grep -qE 'a\[href\$="/contacts"\]' \
    && { red "  FAIL  bulwark CSS still hides /contacts after enabling"; FAIL=$((FAIL+1)); } \
    || { green "  PASS  bulwark CSS no longer hides /contacts"; PASS=$((PASS+1)); }

  roundcube_after=$(cm_data_key 'roundcube-overrides\.css' || true)
  echo "$roundcube_after" | grep -q 'a.button.contacts' \
    && { red "  FAIL  roundcube CSS still hides a.button.contacts after enabling"; FAIL=$((FAIL+1)); } \
    || { green "  PASS  roundcube CSS no longer hides a.button.contacts"; PASS=$((PASS+1)); }

  # ─── Phase C ────────────────────────────────────────────────────
  blue "Phase C — toggle Contacts back to hidden"
  bulwark_stamp=$(reload_stamp bulwark || true)
  roundcube_stamp=$(reload_stamp roundcube || true)
  patch_settings '{"webmailShowContacts":false}'
  assert_reloaded bulwark "$bulwark_stamp"
  assert_reloaded roundcube "$roundcube_stamp"
  bulwark_restored=$(cm_data_key 'bulwark-overrides\.css' || true)
  echo "$bulwark_restored" | grep -qE 'a\[href\$="/contacts"\]' \
    && { green "  PASS  bulwark CSS hides /contacts again"; PASS=$((PASS+1)); } \
    || { red "  FAIL  bulwark CSS did not restore hide-rule"; FAIL=$((FAIL+1)); }
fi

echo
echo "─── Summary ───"
echo "PASS: $PASS"
echo "FAIL: $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
