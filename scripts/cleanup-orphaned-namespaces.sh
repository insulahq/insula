#!/usr/bin/env bash
#
# cleanup-orphaned-namespaces.sh — delete the namespaces of tenants that no
# longer exist (`platform-ops cluster gc-namespaces`).
#
# A tenant namespace is one that carries the `tenant=<tenant id>` label the
# platform sets when it provisions a tenant. It is ORPHANED when no row in the
# platform database's tenants table has that id or that namespace name — what
# a tenant delete leaves behind when its namespace delete failed. A namespace
# without the label is never touched, whatever its name.
#
# Kept, and listed with the reason:
#   - a namespace younger than MIN_AGE_MINUTES (default 15: a tenant may be
#     being provisioned);
#   - one already terminating;
#   - one that still holds PersistentVolumeClaims, unless --with-volumes. After
#     the platform database was restored from an older backup, the tenants
#     created since have namespaces and data but no rows: their volumes are
#     the only copy of that data.
#
# Run it on a server node as root (it reads /etc/rancher/k3s/k3s.yaml), or set
# KUBECONFIG / KUBECTL. It reads the tenants table from the CloudNativePG
# primary of the platform database, so the list is complete; a failed read
# stops the run, and an empty tenants table while tenant namespaces exist is
# refused rather than read as "every namespace is orphaned".
#
# Usage:
#   cleanup-orphaned-namespaces.sh                  # list, then ask
#   cleanup-orphaned-namespaces.sh --dry-run        # list only
#   cleanup-orphaned-namespaces.sh --yes            # delete without asking
#   cleanup-orphaned-namespaces.sh --with-volumes   # also delete orphans that hold volumes
#
# Environment:
#   KUBECTL      kubectl command (default: kubectl)
#   KUBECONFIG   default /etc/rancher/k3s/k3s.yaml when that file is readable
#   MIN_AGE_MINUTES  keep orphans younger than this (default 15)
#
# Exit codes: 0 done, nothing to do, or declined at the prompt · 1 a delete
#             failed · 2 usage · 3 the cluster or the platform database could
#             not be read · 4 refused: no tenant rows while tenant namespaces
#             exist · 5 orphans listed, but no terminal to ask and no --yes

set -euo pipefail

DRY_RUN=false
ASSUME_YES=false
WITH_VOLUMES=false
MIN_AGE_MINUTES="${MIN_AGE_MINUTES:-15}"
[[ "$MIN_AGE_MINUTES" =~ ^[0-9]+$ ]] || { echo "error: MIN_AGE_MINUTES must be a whole number" >&2; exit 2; }
MIN_AGE_SECONDS=$((MIN_AGE_MINUTES * 60))
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    --yes|-y) ASSUME_YES=true ;;
    --with-volumes) WITH_VOLUMES=true ;;
    -h|--help) sed -n '2,42p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "error: unknown argument '$arg' (see --help)" >&2; exit 2 ;;
  esac
done

if [[ -z "${KUBECONFIG:-}" && -r /etc/rancher/k3s/k3s.yaml ]]; then
  export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
fi
KUBECTL="${KUBECTL:-kubectl}"
kc() { $KUBECTL "$@"; }

# ── tenant namespaces in the cluster ──────────────────────────────────
# Fields are separated by '|', which no namespace name, label value, phase or
# timestamp contains. Not a tab: `read` collapses empty whitespace-separated
# fields, and an empty label value would shift every field after it.
if ! all_ns=$(kc get namespaces -o jsonpath='{range .items[*]}{.metadata.name}{"|"}{.metadata.labels.tenant}{"|"}{.status.phase}{"|"}{.metadata.creationTimestamp}{"|"}{.metadata.uid}{"\n"}{end}'); then
  echo "error: could not list namespaces through kubectl" >&2
  exit 3
fi
# A tenant namespace has a non-empty `tenant` label. Any other namespace named
# tenant-* (no label, or an empty one) is reported and never touched.
ns_rows=$(awk -F'|' '$2 != ""' <<<"$all_ns")
unlabelled=$(awk -F'|' '$1 ~ /^tenant-/ && $2 == "" {print $1}' <<<"$all_ns")

if [[ -z "$ns_rows" ]]; then
  echo "No tenant namespaces (label 'tenant') in the cluster."
  [[ -n "$unlabelled" ]] && printf 'Not touched, no tenant label: %s\n' "$(tr '\n' ' ' <<<"$unlabelled")"
  exit 0
fi

# ── tenants in the platform database ──────────────────────────────────
primary=$(kc -n platform get pod -l cnpg.io/cluster=system-db,cnpg.io/instanceRole=primary \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [[ -z "$primary" ]]; then
  echo "error: no primary pod of the platform database (cnpg.io/cluster=system-db) found" >&2
  exit 3
fi
# Every row carries the table's row count, from the same snapshot, so a list
# cut short anywhere between the database and here is caught.
if ! tenant_rows=$(kc -n platform exec "$primary" -c postgres -- \
    psql -U postgres -d platform -v ON_ERROR_STOP=1 -tA -F '|' \
    -c "SELECT count(*) OVER (), id, kubernetes_namespace FROM tenants"); then
  echo "error: could not read the tenants table on $primary" >&2
  exit 3
fi
read_count=$(grep -c . <<<"$tenant_rows" || true)
tenant_count=$(head -n1 <<<"$tenant_rows" | cut -d'|' -f1)
tenant_count="${tenant_count:-0}"
if [[ ! "$tenant_count" =~ ^[0-9]+$ ]] || (( read_count != tenant_count )); then
  echo "error: read $read_count tenant rows but the table reports ${tenant_count}; not deciding on a partial list" >&2
  exit 3
fi
if (( tenant_count == 0 )); then
  echo "error: the tenants table is empty but $(grep -c . <<<"$ns_rows") tenant namespaces exist." >&2
  echo "       That is a wrong or half-restored database, not a cluster of orphans. Nothing deleted." >&2
  exit 4
fi
known_ids=$(cut -d'|' -f2 <<<"$tenant_rows")
known_names=$(cut -d'|' -f3 <<<"$tenant_rows")

# ── decide ────────────────────────────────────────────────────────────
now=$(date -u +%s)
delete=()
declare -A uid_of=()
report=()
while IFS='|' read -r name tenant phase created uid; do
  [[ -z "$name" || -z "$tenant" ]] && continue
  if grep -Fxq -- "$tenant" <<<"$known_ids" || grep -Fxq -- "$name" <<<"$known_names"; then
    continue
  fi
  if [[ "$phase" == "Terminating" ]]; then
    report+=("$name"$'\t'"kept: already terminating"); continue
  fi
  created_s=$(date -u -d "$created" +%s 2>/dev/null || echo "$now")
  if (( now - created_s < MIN_AGE_SECONDS )); then
    report+=("$name"$'\t'"kept: younger than $((MIN_AGE_SECONDS / 60)) minutes"); continue
  fi
  if ! pvcs=$(kc -n "$name" get persistentvolumeclaims -o name); then
    report+=("$name"$'\t'"kept: its volumes could not be listed"); continue
  fi
  pvc_count=$(grep -c . <<<"$pvcs" || true)
  if (( pvc_count > 0 )) && [[ "$WITH_VOLUMES" != true ]]; then
    report+=("$name"$'\t'"kept: holds $pvc_count volume(s) (--with-volumes deletes it)"); continue
  fi
  holds=""
  (( pvc_count > 0 )) && holds=", $pvc_count volume(s)"
  delete+=("$name")
  uid_of[$name]="$uid"
  report+=("$name"$'\t'"delete (tenant $tenant has no row$holds)")
done <<<"$ns_rows"

echo "Tenant namespaces: $(grep -c . <<<"$ns_rows") · tenants in the database: $tenant_count"
if (( ${#report[@]} == 0 )); then
  echo "No orphaned tenant namespaces."
else
  echo "Orphaned tenant namespaces:"
  for line in "${report[@]}"; do printf '  %-48s %s\n' "${line%%$'\t'*}" "${line#*$'\t'}"; done
fi
[[ -n "$unlabelled" ]] && printf 'Not touched, no tenant label: %s\n' "$(tr '\n' ' ' <<<"$unlabelled")"

if (( ${#delete[@]} == 0 )); then
  exit 0
fi
if [[ "$DRY_RUN" == true ]]; then
  echo "(dry run: nothing deleted)"
  exit 0
fi
if [[ "$ASSUME_YES" != true ]]; then
  if [[ ! -t 0 ]]; then
    echo "Not a terminal and no --yes: nothing deleted." >&2
    exit 5
  fi
  read -r -p "Delete ${#delete[@]} namespace(s)? [y/N] " reply
  [[ "$reply" == y || "$reply" == Y ]] || { echo "Nothing deleted."; exit 0; }
fi

# Each namespace is checked again right before its delete: still the same
# object (uid) and still labelled for a tenant that has no row. A namespace
# re-created under the same name since the listing is left alone.
failed=0
skipped=0
for name in "${delete[@]}"; do
  now_state=$(kc get namespace "$name" -o jsonpath='{.metadata.uid}{"|"}{.metadata.labels.tenant}' 2>/dev/null || true)
  if [[ "${now_state%%|*}" != "${uid_of[$name]}" ]] || grep -Fxq -- "${now_state#*|}" <<<"$known_ids"; then
    echo "  skipped $name (changed since it was listed)"
    skipped=$((skipped + 1)); continue
  fi
  if kc delete namespace "$name" --wait=false >/dev/null; then
    echo "  delete requested: $name"
  else
    echo "  FAILED  $name" >&2
    failed=$((failed + 1))
  fi
done
echo "Done: $(( ${#delete[@]} - failed - skipped )) delete(s) requested (the namespaces terminate in the background), $skipped skipped, $failed failed."
(( failed == 0 ))
