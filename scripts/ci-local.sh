#!/usr/bin/env bash
#
# Run the CI checks LOCALLY, before pushing.
#
# Why this exists
# ---------------
# Backend CI went red on one commit and stayed red for three more
# pushes and roughly eight hours. The cause was a single guard violation
# (a route casting `request.body` instead of parsing it). It went unnoticed
# because "CI is green" was inferred from the per-job notifications that
# happened to be seen, rather than checked — and a job that finishes after you
# look away is invisible.
#
# Two habits caused that, and this script removes the second:
#
#   1. Watch every job to a TERMINAL state before calling a push good.
#   2. Run the checks locally FIRST, so a guard violation never reaches CI.
#
# Usage:
#   ./scripts/ci-local.sh            # checks affected by your diff vs origin/development
#   ./scripts/ci-local.sh --all      # everything, regardless of the diff
#   ./scripts/ci-local.sh --quiet    # print only failures and a one-line summary
#                                    # (for agents; combine with --all)
#
# "Your diff" is the committed branch diff against the base PLUS uncommitted
# and untracked files, so it can run before the first commit.
#
# This is not a replacement for CI — it cannot build images or reach a live
# PowerDNS. It is the fast 90% that catches what review does not.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

ALL=0
QUIET=0
for arg in "$@"; do
  case "$arg" in
    --all) ALL=1 ;;
    -q|--quiet) QUIET=1 ;;
    *) echo "usage: $0 [--all] [--quiet]" >&2; exit 2 ;;
  esac
done

BASE="${CI_LOCAL_BASE:-origin/development}"
CHANGED="$( {
  git diff --name-only "$BASE"...HEAD 2>/dev/null
  git diff --name-only HEAD 2>/dev/null
  git ls-files --others --exclude-standard 2>/dev/null
} | sort -u )"
if [[ -z "$CHANGED" ]]; then
  [[ "$QUIET" == "1" ]] || echo "note: no diff against $BASE — running everything"
  ALL=1
fi

touches() { [[ "$ALL" == "1" ]] && return 0; grep -qE "$1" <<< "$CHANGED"; }

if [[ -t 1 ]]; then
  GREEN='\033[32m'; RED='\033[31m'; DIM='\033[2m'; RESET='\033[0m'
else
  GREEN=''; RED=''; DIM=''; RESET=''
fi
# say: section headers and other chatter, suppressed by --quiet.
say() { [[ "$QUIET" == "1" ]] || echo "$@"; }
pass=0; fail=0; skipped=0
FAILED_NAMES=()

# SECTION names the workspace in failure lines, so a --quiet FAIL is self-describing.
SECTION=""
section() { SECTION="$1"; say "$1"; }

run() {
  local name="$1"; shift
  [[ "$QUIET" == "1" ]] || printf '  %-48s ' "$name"
  if out="$("$@" 2>&1)"; then
    [[ "$QUIET" == "1" ]] || printf '%bPASS%b\n' "$GREEN" "$RESET"
    pass=$((pass+1))
  else
    if [[ "$QUIET" == "1" ]]; then
      printf 'FAIL %s: %s\n' "$SECTION" "$name"
    else
      printf '%bFAIL%b\n' "$RED" "$RESET"
    fi
    fail=$((fail+1)); FAILED_NAMES+=("$SECTION: $name")
    sed 's/^/      /' <<< "$out" | tail -15
  fi
}

skip() {
  [[ "$QUIET" == "1" ]] || printf '  %-48s %bskipped (not in diff)%b\n' "$1" "$DIM" "$RESET"
  skipped=$((skipped+1))
}

# Checks that need a tool this machine may not have. Reported as UNAVAILABLE,
# never as FAIL.
#
# This distinction is the difference between a script people run and a script
# people ignore. `ci-admin-auth-check` needs kubectl; calling its absence a
# failure would make ci-local red on a clean tree, and a tool that is red when
# nothing is wrong teaches you to skip it — which is precisely the habit that
# let a genuine red build survive three pushes.
# A value may list alternatives separated by "|"; any one of them is enough.
declare -A NEEDS_TOOL=(
  [ci-admin-auth-check]=kubectl
  [ci-firewall-check]=kubectl
  [ci-stalwart-launcher-check]='kustomize|kubectl'
)
unavailable=0
UNAVAILABLE_NAMES=()

run_guard() {
  local g="$1"
  local need="${NEEDS_TOOL[$g]:-}"
  local have=1 tool
  if [[ -n "$need" ]]; then
    have=0
    for tool in ${need//|/ }; do command -v "$tool" >/dev/null 2>&1 && have=1; done
  fi
  if [[ "$have" == "0" ]]; then
    [[ "$QUIET" == "1" ]] || printf '  %-48s %bUNAVAILABLE (needs %s) — CI runs it%b\n' "$g" "$DIM" "$need" "$RESET"
    unavailable=$((unavailable+1)); UNAVAILABLE_NAMES+=("$g")
    return 0
  fi
  run "$g" "./scripts/$g.sh"
}

say "── ci-local ─────────────────────────────────────────────────────────"
say "base: $BASE   mode: $([[ $ALL == 1 ]] && echo all || echo changed-only)"
say

# ── api-contracts ───────────────────────────────────────────────────────
# Built FIRST and unconditionally: the backend typecheck resolves against its
# compiled dist, and a stale dist produces phantom errors that mask real ones
# (measured: 100 phantom errors hiding 4 genuine).
section "api-contracts"
run "build (tsc --build --force)" \
  node_modules/.bin/tsc --build --force packages/api-contracts
if touches '^packages/api-contracts/'; then
  run "tests" npm run --silent test -w @insula/api-contracts
fi
say

# ── ui-restore-cart ─────────────────────────────────────────────────────
# Both panels compile against its dist, so build it before their typecheck.
if touches '^(packages/|backend/|frontend/)'; then
  section "ui-restore-cart"
  run "build (tsc --build --force)" \
    node_modules/.bin/tsc --build --force packages/ui-restore-cart
  say
fi

# ── backend ─────────────────────────────────────────────────────────────
if touches '^(backend/|packages/api-contracts/)'; then
  section "backend"
  run "lint"       npm run --silent lint -w @insula/backend
  run "typecheck"  npm run --silent typecheck -w @insula/backend
  run "tests"      npm run --silent test -w @insula/backend
  say
else
  section "backend"; skip "lint / typecheck / tests"; say
fi

# ── backend and panels together ─────────────────────────────────────────
if touches '^(backend/|packages/|frontend/|scripts/audit-response-drift)'; then
  section "response drift"
  run "panels expect what routes return" node scripts/audit-response-drift.cjs --check
  say
fi

# ── both panels ─────────────────────────────────────────────────────────
if touches '^(packages/ui-|frontend/|scripts/audit-muted-text)'; then
  section "grey text"
  run "readable in both themes" node scripts/audit-muted-text.cjs --check
  say
fi

# ── guards that Backend CI runs ─────────────────────────────────────────
section "backend CI guards"
for g in ci-route-body-validation-check ci-mail-sdk-shape ci-no-longhorn-in-mail \
         ci-mail-arch-regressions ci-tenant-bundles-schema-audit \
         ci-tenant-bundles-resource-audit ci-config-dump-restore-parity \
         ci-tenant-pod-placement ci-cert-renewal-window-check; do
  if [[ -x "scripts/$g.sh" ]]; then run_guard "$g"; fi
done
say

# ── guards that Infrastructure CI runs ──────────────────────────────────
section "infrastructure CI guards"
for g in ci-notification-template-coverage ci-notification-variable-contract \
         ci-notification-retention-check ci-migration-safety-check \
         ci-drizzle-array-binding-check \
         ci-workflow-paths-parity \
         ci-integration-coverage ci-admin-auth-check ci-no-pinned-domains \
         ci-system-tenant-check ci-gitops-structure-check \
         ci-stalwart-launcher-check; do
  if [[ -x "scripts/$g.sh" ]]; then run_guard "$g"; fi
done
if touches '^(k8s/|scripts/(test-)?ci-config-reload-check)'; then
  if command -v kubectl >/dev/null 2>&1; then
    run "ci-config-reload-check" python3 scripts/ci-config-reload-check.py
    run "ci-config-reload-check, its own tests" python3 scripts/test-ci-config-reload-check.py
  else
    unavailable=$((unavailable+1)); UNAVAILABLE_NAMES+=("ci-config-reload-check (needs kubectl)")
  fi
fi
say

# ── panels ──────────────────────────────────────────────────────────────
for panel in admin-panel tenant-panel; do
  if touches "^(frontend/$panel/|packages/)"; then
    section "$panel"
    run "lint"      npm run --silent lint -w @insula/"$panel"
    run "typecheck" npm run --silent typecheck -w @insula/"$panel"
    run "tests"     npm run --silent test -w @insula/"$panel"
    say
  fi
done

if [[ "$QUIET" == "1" ]]; then
  if [[ "$fail" -gt 0 ]]; then
    failed_list="$(printf '%s; ' "${FAILED_NAMES[@]}")"
    printf 'RED — %d passed, %d FAILED, %d skipped (%s)\n' "$pass" "$fail" "$skipped" "${failed_list%; }"
  else
    printf 'GREEN — %d passed, %d skipped\n' "$pass" "$skipped"
  fi
  [[ "$unavailable" -gt 0 ]] && printf 'not checked locally (CI will): %s\n' "${UNAVAILABLE_NAMES[*]}"
  [[ "$fail" -gt 0 ]] && exit 1
  exit 0
fi

echo "────────────────────────────────────────────────────────────────────"
if [[ "$fail" -gt 0 ]]; then
  printf '%bRED%b — %d passed, %d FAILED, %d skipped\n' "$RED" "$RESET" "$pass" "$fail" "$skipped"
  printf '  failed: %s\n' "${FAILED_NAMES[*]}"
  [[ "$unavailable" -gt 0 ]] && printf '  not checked locally (CI will): %s\n' "${UNAVAILABLE_NAMES[*]}"
  echo
  echo "Do not push. CI will fail the same way, and a red branch that stays red"
  echo "is how three more commits land on top of the break."
  exit 1
fi
printf '%bGREEN%b — %d passed, %d skipped, %d unavailable here\n' "$GREEN" "$RESET" "$pass" "$skipped" "$unavailable"
if [[ "$unavailable" -gt 0 ]]; then
  # Named, never silent: an unrun check is not a passed check.
  printf '  not checked locally (CI will): %s\n' "${UNAVAILABLE_NAMES[*]}"
fi
echo
echo "This does NOT replace watching CI: it cannot build images or reach a live"
echo "PowerDNS. Watch every job to a terminal state before calling a push good."
