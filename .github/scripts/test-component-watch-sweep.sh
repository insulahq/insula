#!/usr/bin/env bash
# test-component-watch-sweep.sh — unit tests for the weekly component-watch
# issue body: a ledger verdict past its review_by date must be listed.
#
# CI checks only that an `accepted` entry HAS a review_by; nothing else read the
# date, so verdicts past it stayed silent. The weekly issue is the tracker every
# session reads first, so it is where a due review shows.
#
# Exit: 0 all pass · 1 any failure
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SWEEP="$HERE/component-watch-sweep.py"
TMP="$(mktemp -d)"
# tmpfs leftovers pin node RAM — clean up on every exit path.
trap 'rm -rf "$TMP"' EXIT

pass=0
fail=0
ok()  { printf '  PASS %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  FAIL %s\n' "$1"; fail=$((fail+1)); }

echo '{}' > "$TMP/osv.json"
echo '[]' > "$TMP/latest.json"
printf 'components:\n  - id: nginx\n    tier: "1"\n' > "$TMP/components.yaml"
past=$(date -u -d '-10 days' +%F)
future=$(date -u -d '+30 days' +%F)
today=$(date -u +%F)
cat > "$TMP/ledger.yaml" <<YAML
schema_version: 1
entries:
  - id: CVE-PAST-1
    component: nginx
    severity: critical
    status: not_affected
    review_by: "$past"
    trivy_scope: { images: ["nginx"] }
  - id: CVE-TODAY-1
    component: nginx
    severity: critical
    status: accepted
    review_by: "$today"
  - id: CVE-FUTURE-1
    component: nginx
    severity: critical
    status: not_affected
    review_by: "$future"
  - id: CVE-FIXED-1
    component: nginx
    severity: critical
    status: fixed
    review_by: "$past"
  - id: CVE-NODATE-1
    component: nginx
    severity: high
    status: not_affected
YAML

body="$(python3 "$SWEEP" "$TMP/osv.json" "$TMP/latest.json" "$TMP/components.yaml" "$TMP/ledger.yaml")" \
  || { echo "sweep failed"; exit 1; }
section="$(printf '%s\n' "$body" | awk '/^## Ledger verdicts due for review/{f=1} /^## /{if(f&&!/due for review/)exit} f')"

printf '%s' "$section" | grep -q '^## Ledger verdicts due for review (2)' \
  && ok "two verdicts are due" || bad "two verdicts are due (got: $(printf '%s' "$section" | head -1))"
printf '%s' "$section" | grep -q "| CVE-PAST-1 | nginx | not_affected | nginx | 10d past $past |" \
  && ok "a past date is listed with its age and images" || bad "a past date is listed with its age and images"
printf '%s' "$section" | grep -q '| CVE-TODAY-1 |' \
  && ok "a date of today is due" || bad "a date of today is due"
printf '%s' "$section" | grep -q 'CVE-FUTURE-1' \
  && bad "a future date is not listed" || ok "a future date is not listed"
printf '%s' "$section" | grep -q 'CVE-FIXED-1' \
  && bad "a fixed entry is not listed" || ok "a fixed entry is not listed"
printf '%s' "$section" | grep -q 'CVE-NODATE-1' \
  && bad "an entry without a date is not listed" || ok "an entry without a date is not listed"

printf 'schema_version: 1\nentries: []\n' > "$TMP/empty.yaml"
python3 "$SWEEP" "$TMP/osv.json" "$TMP/latest.json" "$TMP/components.yaml" "$TMP/empty.yaml" \
  | grep -q '^## Ledger verdicts due for review (0)' \
  && ok "an empty ledger shows the section with 0" || bad "an empty ledger shows the section with 0"

echo
echo "RESULT: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
