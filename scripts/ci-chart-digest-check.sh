#!/usr/bin/env bash
# ci-chart-digest-check — every Helm chart the platform installs on a host is
# checked against a pinned SHA-256 before it is installed.
#
# A chart repository can serve other bytes under a version it already
# published; a version pin alone does not stop that. So:
#   1. bootstrap.sh installs every chart from fetch_pinned_chart's verified
#      archive, never from a `<repo>/<chart>` reference;
#   2. every fetch_pinned_chart call's version pin has a CHART_SHA256 entry
#      (a chart bump without its digest fails here, not on a fresh install);
#   3. CHART_SHA256 holds no entry nothing installs (a stale digest left by a
#      bump);
#   4. a host-migration from a release after CHART_DIGEST_SINCE that runs
#      `helm upgrade`/`install` pulls the archive and checks it with
#      `sha256sum -c` instead of installing a `<repo>/<chart>` reference.
#      Earlier migrations predate the rule and have already run.
#
# Exit 0 = OK, 1 = violation.
set -euo pipefail
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
BOOTSTRAP="$REPO_ROOT/scripts/bootstrap.sh"
MIGRATIONS="$REPO_ROOT/platform/host-migrations"
CHART_DIGEST_SINCE="2026.12.6"
errors=0
err() { echo "::error::ci-chart-digest-check: $*" >&2; errors=$((errors + 1)); }

# 1. No helm install from a repository reference in bootstrap.sh.
while IFS= read -r line; do
  err "bootstrap.sh:${line} installs a chart from a repository reference — install the archive fetch_pinned_chart prints."
done < <(grep -nE '^\s*helm_cmd (upgrade|install)\b' "$BOOTSTRAP" \
           | grep -vE '(upgrade|install)( --install)? [a-z0-9-]+ "\$\{[a-z_]+_chart\}"' | cut -d: -f1)

# The digest table, as key=value lines.
digests=$(sed -n '/^declare -A CHART_SHA256=(/,/^)/p' "$BOOTSTRAP" \
            | sed -nE 's/^[[:space:]]*\[([a-z0-9.-]+)\]="([0-9a-f]*)".*/\1=\2/p')
[[ -n "$digests" ]] || err "bootstrap.sh has no CHART_SHA256 table."

# 2. Every fetch_pinned_chart call resolves to a pinned digest.
used=""
while IFS= read -r call; do
  ref=$(sed -nE 's/.*fetch_pinned_chart ([a-z0-9-]+\/[a-z0-9-]+) "\$\{([A-Z0-9_]+)\}".*/\1/p' <<<"$call")
  var=$(sed -nE 's/.*fetch_pinned_chart ([a-z0-9-]+\/[a-z0-9-]+) "\$\{([A-Z0-9_]+)\}".*/\2/p' <<<"$call")
  if [[ -z "$ref" || -z "$var" ]]; then
    err "cannot read the chart and version variable in: ${call}"
    continue
  fi
  ver=$(sed -nE "s/^${var}=\"([^\"]+)\".*/\1/p" "$BOOTSTRAP" | head -1)
  if [[ -z "$ver" ]]; then
    err "${ref}: its version pin ${var} has no literal value in bootstrap.sh."
    continue
  fi
  key="${ref#*/}-${ver#v}"
  used+="${key}"$'\n'
  sha=$(sed -nE "s/^${key//./\\.}=(.*)/\1/p" <<<"$digests")
  if [[ -z "$sha" ]]; then
    err "${ref} ${ver} (${var}) has no CHART_SHA256 entry [${key}] — add the archive's SHA-256 (helm pull ${ref} --version ${ver}; sha256sum)."
  elif ! [[ "$sha" =~ ^[0-9a-f]{64}$ ]]; then
    err "CHART_SHA256[${key}] is not a SHA-256: ${sha}"
  fi
done < <(grep -E '^[^#]*fetch_pinned_chart [a-z0-9-]+/' "$BOOTSTRAP")

# 3. No stale digests.
while IFS='=' read -r key _; do
  [[ -z "$key" ]] && continue
  grep -qxF "$key" <<<"$used" || err "CHART_SHA256[${key}] is not used by any fetch_pinned_chart call — remove it (left by a chart bump?)."
done <<<"$digests"

# 4. New host-migrations verify the chart they install.
checked=0
for dir in "$MIGRATIONS"/*/; do
  rel=$(basename "$dir")
  [[ "$rel" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
  newest=$(printf '%s\n%s\n' "$CHART_DIGEST_SINCE" "$rel" | sort -V | tail -1)
  [[ "$rel" != "$CHART_DIGEST_SINCE" && "$newest" == "$rel" ]] || continue
  for f in "$dir"*.sh; do
    [[ -f "$f" && "$f" != *.test.sh ]] || continue
    grep -qE '^[^#]*"?\$\{?HELM\}?"? (upgrade|install)\b' "$f" || continue
    checked=$((checked + 1))
    if grep -nE '^[^#]*"?\$\{?HELM\}?"? (upgrade|install)( --install)? [a-z0-9-]+ [a-z0-9-]+/[a-z0-9-]+' "$f" >/dev/null; then
      err "${f#"$REPO_ROOT"/}: installs a chart from a repository reference — pull it, check it with sha256sum -c, install the archive (platform/host-migrations/README.md)."
    elif ! grep -qE 'sha256sum (-c|--check)' "$f"; then
      err "${f#"$REPO_ROOT"/}: runs helm upgrade/install but never checks a chart archive with sha256sum -c."
    fi
  done
done

if (( errors > 0 )); then
  echo "ci-chart-digest-check: ${errors} violation(s)." >&2
  exit 1
fi
echo "ci-chart-digest-check: OK — $(grep -c . <<<"$used") bootstrap chart(s) pinned by SHA-256, ${checked} host-migration(s) after ${CHART_DIGEST_SINCE} installing charts."
