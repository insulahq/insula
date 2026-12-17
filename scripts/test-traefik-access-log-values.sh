#!/usr/bin/env bash
# The Traefik access log is configured in two places that must agree:
#   - bootstrap.sh's TRAEFIKVALUES heredoc (fresh installs)
#   - platform/host-migrations/2026.10.3/0002-traefik-access-log-helm-values.sh
#     (existing clusters, embedded DESIRED values)
# and the chart renders nothing unless accessLog.enabled is true — the defect
# that left every install without an access log while its values looked right.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BOOT="$HERE/scripts/bootstrap.sh"
MIG="$HERE/platform/host-migrations/2026.10.3/0002-traefik-access-log-helm-values.sh"
pass=0; fail=0
ok(){ echo "  ok: $*"; pass=$((pass+1)); }
no(){ echo "  FAIL: $*"; fail=$((fail+1)); }
command -v yq >/dev/null 2>&1 && yq --version 2>/dev/null | grep -q mikefarah \
  || { echo "FAIL: mikefarah yq v4 required"; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

sed -n "/<<'TRAEFIKVALUES'/,/^TRAEFIKVALUES$/p" "$BOOT" | sed '1d;$d' > "$WORK/values.yaml"
[[ -s "$WORK/values.yaml" ]] || { echo "FAIL: TRAEFIKVALUES heredoc not found in bootstrap.sh"; exit 1; }
yq -o=json '{"accessLog": .accessLog, "additionalVolumeMounts": .additionalVolumeMounts,
  "deployment": {"additionalVolumes": .deployment.additionalVolumes,
                 "initContainers": .deployment.initContainers}}' "$WORK/values.yaml" \
  | jq -S . > "$WORK/boot.json"
sed -n "/<<'DESIREDJSON'/,/^DESIREDJSON$/p" "$MIG" | sed '1d;$d' | jq -S . > "$WORK/mig.json"
# This migration owns only the volumes it declares (it merges by name). Later
# volumes in bootstrap's list belong to later migrations and are checked there —
# traefik-plugin-modsecurity by scripts/test-traefik-modsecurity-plugin-migration.sh.
jq -S --slurpfile mig "$WORK/mig.json" \
  '.deployment.additionalVolumes |= map(select(.name as $n | [$mig[0].deployment.additionalVolumes[].name] | index($n)))' \
  "$WORK/boot.json" > "$WORK/boot.scoped.json" && mv "$WORK/boot.scoped.json" "$WORK/boot.json"

[[ "$(jq -r '.accessLog.enabled' "$WORK/boot.json")" == "true" ]] \
  && ok "bootstrap sets accessLog.enabled: true (the chart renders nothing without it)" \
  || no "bootstrap's accessLog.enabled is not true"
[[ "$(jq -r '.accessLog.filePath' "$WORK/boot.json")" == "/var/log/traefik/access.log" ]] \
  && ok "bootstrap writes the file the CrowdSec agent tails" || no "unexpected accessLog.filePath"
# The init containers' IMAGE is the one field a later migration moves: 0002 is
# shipped (its body is frozen) and says so in its `# superseded-images:`
# header; 2026.10.23/0004 replaced it, and 2026.12.9/0002 sets the image fresh
# installs get. So the chain is what must equal bootstrap: 0002's values with
# the last migration's image.
MID="$HERE/platform/host-migrations/2026.10.23/0004-traefik-init-images-crowdsec-plugin.sh"
SUP="$HERE/platform/host-migrations/2026.12.9/0002-traefik-chart-43-2-0-bump.sh"
sup_img=$(sed -n 's/^INIT_IMAGE="\(.*\)"$/\1/p' "$SUP")
grep -q "^# superseded-images: .*(2026.10.23/0004" "$MIG" \
  && ok "0002 names 2026.10.23/0004 as the migration that replaces its init image" \
  || no "0002 has no '# superseded-images:' header pointing at 2026.10.23/0004"
grep -q "^# superseded-images: .*(2026.12.9/0002" "$MID" \
  && ok "2026.10.23/0004 names 2026.12.9/0002 as the migration that replaces its init image" \
  || no "2026.10.23/0004 has no '# superseded-images:' header pointing at 2026.12.9/0002"
jq -S --arg img "$sup_img" '.deployment.initContainers |= map(.image = $img)' "$WORK/mig.json" > "$WORK/mig.chain.json"
if diff -u "$WORK/boot.json" "$WORK/mig.chain.json" > "$WORK/diff.txt"; then
  ok "migration DESIRED values (+ the last init image, ${sup_img}) == bootstrap's fresh-install values"
else
  no "migration chain and bootstrap disagree:"; sed 's/^/      /' "$WORK/diff.txt"
fi
grep -q -- '--reuse-values' "$MIG" && grep -q -- '--version "${deployed_ver}"' "$MIG" \
  && ok "migration keeps the release values and never moves the chart" \
  || no "migration must use --reuse-values and pin the deployed chart version"

# ── Retention: bootstrap's fragment/units == the 2026.10.3/0003 migration's ──
RET="$HERE/platform/host-migrations/2026.10.3/0003-traefik-access-log-retention.sh"
boot_var() { # <DELIM> — body of bootstrap's heredoc with that delimiter
  local body; body="$(sed -n "/<<'$1'\$/,/^$1\$/p" "$BOOT" | sed '1d;$d')"
  [[ -n "$body" ]] && printf '%s\n' "$body" || echo "<missing heredoc $1>"
}
mig_heredoc() { sed -n "/<<'$1'/,/^$1\$/p" "$RET" | sed '1d;$d'; }
for pair in TRAEFIKLOGROTATE:FRAGMENT TRAEFIKLOGROTATESERVICE:SERVICE TRAEFIKLOGROTATETIMER:TIMER; do
  v="${pair%%:*}"; h="${pair#*:}"
  if diff -u <(boot_var "$v") <(mig_heredoc "$h") > "$WORK/rdiff.txt"; then
    ok "retention ${h,,}: bootstrap == migration"
  else
    no "retention ${h,,} differs:"; sed 's/^/      /' "$WORK/rdiff.txt"
  fi
done
frag="$(boot_var TRAEFIKLOGROTATE)"
grep -qE '^\s+maxage 30$' <<<"$frag" && grep -qE '^\s+rotate 30$' <<<"$frag" && grep -qE '^\s+daily$' <<<"$frag" \
  && ok "access log kept 30 days and reaped after (daily, rotate 30, maxage 30)" \
  || no "retention is not daily/rotate 30/maxage 30"
grep -qE '^\s+copytruncate$' <<<"$frag" \
  && ok "copytruncate — Traefik and the CrowdSec tail keep their open file" \
  || no "missing copytruncate (Traefik would keep writing to the rotated inode)"
command -v logrotate >/dev/null 2>&1 && {
  printf '%s\n' "$frag" | sed "s#/var/log/traefik/access.log#$WORK/access.log#; /su root root/d" > "$WORK/frag.conf"
  : > "$WORK/access.log"
  logrotate -d -s "$WORK/status" "$WORK/frag.conf" >/dev/null 2>&1 \
    && ok "logrotate parses the fragment" || no "logrotate -d rejects the fragment"
}

echo; echo "traefik access-log values: ${pass} passed, ${fail} failed"
[[ "$fail" -eq 0 ]]
