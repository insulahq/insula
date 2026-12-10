#!/usr/bin/env bash
# Tests fetch_pinned_chart in scripts/bootstrap.sh: a chart is installed only
# from an archive whose SHA-256 matches the pin in CHART_SHA256.
# Run: ./scripts/test-bootstrap-chart-pins.sh   (exit 0 = all pass)
#
# What it must never do matters most: install from an archive that does not
# match, leave a mismatched archive where a re-run would reuse it, or fall back
# to the repository reference when a pin is missing.
set -uo pipefail
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
BOOTSTRAP="$REPO_ROOT/scripts/bootstrap.sh"
pass=0; fail=0
ok()  { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
check() { if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1 — expected [$2], got [$3]"; fi; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# The shipped helper, verbatim.
sed -n '/^CHART_CACHE_DIR=/,/^}/p' "$BOOTSTRAP" > "$WORK/fetch.sh"
grep -q '^fetch_pinned_chart()' "$WORK/fetch.sh" || { echo "FAIL: could not extract fetch_pinned_chart() from $BOOTSTRAP" >&2; exit 1; }

# A chart archive and its digest; the fake `helm_cmd pull` writes it (or a
# tampered copy, per $FAKE_PULL) into the -d directory and counts its calls.
mkdir -p "$WORK/src/demo"
printf 'apiVersion: v2\nname: demo\nversion: 1.2.3\n' > "$WORK/src/demo/Chart.yaml"
tar -czf "$WORK/demo-1.2.3.tgz" -C "$WORK/src" demo
good_sha=$(sha256sum "$WORK/demo-1.2.3.tgz" | awk '{print $1}')
printf 'tampered' > "$WORK/tampered.tgz"

run() {  # run <version> → prints "rc=<n> out=<stdout>"; pull count in $WORK/pulls
  local out rc
  out=$(
    cd "$WORK" || exit 9
    source "$WORK/fetch.sh"
    CHART_CACHE_DIR="$WORK/cache"
    declare -A CHART_SHA256=( [demo-1.2.3]="$good_sha" )
    helm_cmd() {
      echo pull >> "$WORK/pulls"
      [[ "${FAKE_PULL:-good}" == fail ]] && return 1
      local dir="" prev=""
      for a in "$@"; do [[ "$prev" == -d ]] && dir="$a"; prev="$a"; done
      if [[ "${FAKE_PULL:-good}" == good ]]; then cp "$WORK/demo-1.2.3.tgz" "$dir/"; else cp "$WORK/tampered.tgz" "$dir/demo-1.2.3.tgz"; fi
    }
    fetch_pinned_chart repo/demo "$1" 2>"$WORK/stderr"
  ); rc=$?
  printf 'rc=%s out=%s' "$rc" "$out"
}
pulls() { [[ -f "$WORK/pulls" ]] && wc -l < "$WORK/pulls" | tr -d ' ' || echo 0; }
leftovers() { find "$WORK/cache" -name '.pull.*' 2>/dev/null | wc -l | tr -d ' '; }

echo "a matching archive is fetched, verified and its path printed:"
rm -f "$WORK/pulls"
check "first fetch pulls and returns the cached archive" "rc=0 out=$WORK/cache/demo-1.2.3.tgz" "$(FAKE_PULL=good run 1.2.3)"
check "one pull" "1" "$(pulls)"
check "no pull directory left behind" "0" "$(leftovers)"

echo "a re-run reuses an archive that still matches:"
check "second fetch returns the archive" "rc=0 out=$WORK/cache/demo-1.2.3.tgz" "$(FAKE_PULL=good run 1.2.3)"
check "without pulling again" "1" "$(pulls)"
check "a v-prefixed version maps to the same pin" "rc=0 out=$WORK/cache/demo-1.2.3.tgz" "$(FAKE_PULL=good run v1.2.3)"

echo "a cached archive that no longer matches is fetched again:"
printf 'corrupted' > "$WORK/cache/demo-1.2.3.tgz"
rm -f "$WORK/pulls"
check "re-pulled and verified" "rc=0 out=$WORK/cache/demo-1.2.3.tgz" "$(FAKE_PULL=good run 1.2.3)"
check "one pull" "1" "$(pulls)"

echo "a tampered archive is refused:"
rm -rf "$WORK/cache"
check "refused, nothing printed" "rc=1 out=" "$(FAKE_PULL=tampered run 1.2.3)"
check "says why" "1" "$(grep -c 'does not match its pinned SHA-256' "$WORK/stderr")"
check "no archive cached for a re-run to reuse" "absent" "$([[ -e "$WORK/cache/demo-1.2.3.tgz" ]] && echo present || echo absent)"
check "no pull directory left behind" "0" "$(leftovers)"

echo "a failed pull fails:"
check "refused" "rc=1 out=" "$(FAKE_PULL=fail run 1.2.3)"
check "no pull directory left behind" "0" "$(leftovers)"

echo "a version with no pin is refused without pulling:"
rm -f "$WORK/pulls"
check "refused" "rc=1 out=" "$(FAKE_PULL=good run 9.9.9)"
check "never pulled" "0" "$(pulls)"
check "names the missing pin" "1" "$(grep -c 'no pinned SHA-256 for chart repo/demo 9.9.9' "$WORK/stderr")"

echo "every chart bootstrap.sh installs comes from fetch_pinned_chart:"
direct=$(grep -nE '^\s*helm_cmd (upgrade|install)\b' "$BOOTSTRAP" | grep -vE '(upgrade|install)( --install)? [a-z0-9-]+ "\$\{[a-z_]+_chart\}"' || true)
check "no helm install from a repository reference" "" "$direct"

echo
echo "test-bootstrap-chart-pins: ${pass} passed, ${fail} failed"
(( fail == 0 ))
