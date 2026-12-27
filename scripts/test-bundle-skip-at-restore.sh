#!/usr/bin/env bash
# The skip-at-restore list must reach the secrets bundle, whoever writes it.
# Run: ./scripts/test-bundle-skip-at-restore.sh   (exit 0 = all pass)
#
# Why this exists: bootstrap.sh and the daily secrets-backup CronJob read the
# list with a yq expression yq does not accept. The error was hidden and taken
# for "no entries", so a restore applied Secrets the operator had left out.
#
# Both shipped snippets are extracted and run for real; only kubectl is a stub.
set -uo pipefail
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
BOOTSTRAP="$REPO_ROOT/scripts/bootstrap.sh"
CRONJOB="$REPO_ROOT/k8s/base/backup/secrets-backup-cronjob.yaml"

for tool in yq jq; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done

pass=0; fail=0
ok()    { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad()   { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
check() { if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1 — expected [$2], got [$3]"; fi; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# ── the two shipped snippets ──────────────────────────────────────────────
sed -n '/^skip_at_restore_to_json() {/,/^}/p' "$BOOTSTRAP" > "$WORK/bootstrap-fn.sh"
[[ -s "$WORK/bootstrap-fn.sh" ]] || bad "bootstrap.sh defines skip_at_restore_to_json()"

# The whole block that sets the list, up to its closing fi.
sed -n '/^  local skip_at_restore_json=/,/^  fi$/p' "$BOOTSTRAP" > "$WORK/bootstrap-snippet.sh"
[[ -s "$WORK/bootstrap-snippet.sh" ]] || bad "bootstrap.sh reads the allowlist"
# Likewise in the CronJob, with the Flux escape ($${X} → ${X}) undone.
sed -n '/^ *if ! SKIP_YAML=/,/^ *fi$/p' "$CRONJOB" | sed 's/\$\${/${/g' > "$WORK/cron-snippet.sh"
[[ -s "$WORK/cron-snippet.sh" ]] || bad "the CronJob reads the allowlist"

# $1: the allowlist YAML, or FAIL for a kubectl that cannot read it.
# $2: a tool to leave out, as when its download failed.
# shellcheck disable=SC2016
run_snippet() {
  local out
  out=$(LIST="$2" MISSING="${3:-}" bash -c '
    set -euo pipefail
    kubectl() { [[ "$LIST" != FAIL ]] || return 1; printf "%s" "$LIST"; }
    kctl() { kubectl "$@"; }
    warn() { echo "WARNING $*"; }
    if [[ -n "$MISSING" ]]; then eval "$MISSING() { return 127; }"; fi
    source "$1"
    snippet() { source "$2"; printf "%s\n" "${skip_at_restore_json:-${SKIP_JSON:-}}"; }
    snippet "$@"' _ "$WORK/bootstrap-fn.sh" "$WORK/$1" 2>/dev/null)
  if grep -q WARNING <<<"$out" && [[ "$(tail -1 <<<"$out")" == '[]' ]]; then echo REPORTED; else printf '%s\n' "$out"; fi
}
from_bootstrap() { run_snippet bootstrap-snippet.sh "$@"; }
from_cronjob()   { run_snippet cron-snippet.sh "$@"; }

LIST='entries:
  - namespace: platform
    name: session-cookie
    reason: "rotate on restore"
    addedBy: admin@example.test
    addedAt: "2026-12-27T10:00:00Z"'
WANT='[{"namespace":"platform","name":"session-cookie","reason":"rotate on restore","addedBy":"admin@example.test","addedAt":"2026-12-27T10:00:00Z"}]'

for src in from_bootstrap from_cronjob; do
  echo "$src"
  check "an entry is carried over"        "$WANT" "$($src "$LIST")"
  check "entries: [] is an empty list"    '[]' "$($src 'entries: []')"
  check "only comments is an empty list"  '[]' "$($src '# nothing yet')"
  check "a missing ConfigMap is an empty list" '[]' "$($src '')"
  check "a failed read is reported"       REPORTED "$($src FAIL)"
  check "a missing yq is reported"        REPORTED "$($src "$LIST" yq)"
  check "broken YAML is reported"         REPORTED "$($src 'entries: [a')"
  check "entries that is no list is reported" REPORTED "$($src 'entries: "x"')"
  check "an entry without a name is reported" REPORTED "$($src 'entries: [{namespace: platform}]')"
  check "an entry that is plain text is reported" REPORTED "$($src 'entries: [platform/x]')"
  check "two YAML documents are reported" REPORTED "$($src $'entries: []\n---\nentries: []')"
done

# ── both writers put the list into MANIFEST.json ──────────────────────────
echo "manifest"
for f in "$BOOTSTRAP" "$CRONJOB"; do
  # shellcheck disable=SC2016
  check "$(basename "$f") writes it" 2 \
    "$(grep -cE -- '--argjson skip "\$(\$\{SKIP_JSON\}|skip_at_restore_json)"|^ *skipAtRestore: \$skip$' "$f")"
done

# ── the restore tool leaves the listed Secret out ─────────────────────────
echo "restore"
B="$WORK/bundle"; mkdir -p "$B"
for n in session-cookie keep-me; do
  printf 'apiVersion: v1\nkind: Secret\nmetadata: {name: %s, namespace: platform}\n' "$n" > "$B/platform__$n.yaml"
done
entry() {
  jq -nc --arg n "$1" --arg s "$(sha256sum "$B/platform__$1.yaml" | awk '{print $1}')" \
    '{namespace:"platform",name:$n,type:"Opaque",restoreTier:"tier-1-platform",sha256OfYaml:$s}'
}
jq -n --argjson a "$(entry session-cookie)" --argjson b "$(entry keep-me)" \
  --argjson skip "$(from_cronjob "$LIST")" \
  '{bundleFormat:2, entries:[$a,$b], skipAtRestore:$skip}' > "$B/MANIFEST.json"

# A stand-in for age: the restore only needs `age -d -i <key> <file>` to print a tar.
# shellcheck disable=SC2016
printf '#!/bin/sh\ncat "$4"\n' > "$WORK/age"; chmod +x "$WORK/age"
tar -cf "$WORK/bundle.tar.age" -C "$B" .
: > "$WORK/key"
# shellcheck disable=SC1091
out=$(source "$REPO_ROOT/scripts/lib/apply-secrets-bundle.sh"
  AGE="$WORK/age" RESTORE_PROFILE=conservative RESTORE_DRY_RUN=1 \
    apply_secrets_bundle "$WORK/bundle.tar.age" "$WORK/key" 2>&1)
check "the other Secret is applied" 1 "$(grep -c 'would apply platform/keep-me' <<<"$out")"
check "the listed Secret is not"    0 "$(grep -c 'would apply platform/session-cookie' <<<"$out")"

echo; echo "passed: $pass  failed: $fail"
(( fail == 0 ))
