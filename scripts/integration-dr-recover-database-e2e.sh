#!/usr/bin/env bash
# integration-dr-recover-database-e2e.sh
#
# A tenant that lost its namespace (node loss) gets its add-on DATABASE back
# from the DR orchestrator — not only its files.
#
# The orchestrator restores the data in one cart and then redeploys the
# workloads (the post-restore reconcile). No database pod runs during that
# cart, so the databases are restored in a cart of their own AFTER the
# redeploy, into the new instance, as its tenant administrator — which the
# new, empty instance gets set up first (the restore waits for it).
#
# Flow (self-provisioning probe tenant, destructive to it only):
#   1. Create probe tenant; deploy an add-on MariaDB; seed N rows.
#   2. Capture a whole-client bundle (files+config) offsite; assert completed.
#   3. SIMULATE LOSS: delete the tenant namespace (pods + PVC + data gone).
#   4. POST /admin/dr/tenants/:id/recover with reconcile:true.
#   5. Assert: recovery done, a separate databases cart ran and is done, the
#      instance runs again, its administrator account is ready, and the N rows
#      are back.
#   6. Teardown: delete the probe tenant.
#
# Registry tier: manual (slow). Needs an offsite BackupStore assigned to the
# 'tenant' shim class + a plan big enough for a DB. Accepts a preset TOKEN.
# USAGE: source scripts/integration.env first, or set ADMIN_HOST/ADMIN_PASSWORD/
#   SSH_HOST/SSH_KEY/PLATFORM_DOMAIN.
# Preconditions + apex resolution (require_backup_class_or_skip, resolve_platform_apex).
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/integration-env.sh"
set -uo pipefail
: "${ADMIN_HOST:?}" ; : "${ADMIN_EMAIL:=admin@${PLATFORM_DOMAIN:?}}"

# A cluster with no backup target bound to this class cannot run the suite.
# Report SKIPPED instead of a wall of red assertions (: twelve
# suites went red on a fresh cluster purely because nothing was bound).
require_backup_class_or_skip system
: "${SSH_HOST:?}" "${PLATFORM_DOMAIN:?}"
[[ -n "${TOKEN:-}" ]] || : "${ADMIN_PASSWORD:?set ADMIN_PASSWORD or export a preset TOKEN}"
SSH_KEY="${SSH_KEY:-$HOME/hosting-platform.key}"
NODE="$SSH_HOST"
ROWS="${DB_ROWS:-25}"
STAMP=$(date +%s)
pass=0; fail=0
red(){ printf '\033[31m%s\033[0m\n' "$*"; }; grn(){ printf '\033[32m%s\033[0m\n' "$*"; }
cyn(){ printf '\033[36m== %s ==\033[0m\n' "$*"; }
ok(){ grn "  ✓ $*"; pass=$((pass+1)); }; no(){ red "  ✗ $*"; fail=$((fail+1)); }
rd(){ sed -E 's/([0-9]{1,3}\.){3}[0-9]{1,3}/<IP>/g'; }
api(){ local m="$1" p="$2" b="${3:-}" a="${4:-}"; local H=(); [[ -n "$a" ]] && H=(-H "Authorization: Bearer $a")
  if [[ -z "$b" ]]; then curl -sk -w '\n%{http_code}' -X "$m" "$ADMIN_HOST/api/v1$p" "${H[@]}"
  else curl -sk -w '\n%{http_code}' -X "$m" "$ADMIN_HOST/api/v1$p" "${H[@]}" -H 'Content-Type: application/json' -d "$b"; fi; }
parse(){ STATUS=$(printf '%s' "$1"|tail -n1); BODY=$(printf '%s' "$1"|sed '$d'); }
ssh_node(){ ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no -o ConnectTimeout=12 "$NODE" "$@"; }
# Run SQL in the add-on DB pod (mariadb container, root creds).
db_sql(){ ssh_node "kubectl -n $NS exec '$DB_POD' -c '$DB_CONTAINER' -- sh -c 'exec mariadb -u root -p\"\$MARIADB_ROOT_PASSWORD\" -N -B -e \"$1\"'" </dev/null; }

TENANT_ID=""; NS=""; TOKEN="${TOKEN:-}"
cleanup(){ [[ -n "$TENANT_ID" ]] && { cyn "TEARDOWN: delete probe tenant $TENANT_ID"; api DELETE "/tenants/$TENANT_ID" '' "$TOKEN" >/dev/null 2>&1 || true; }; }
trap cleanup EXIT

cyn "0. login + resolve plan/region/backup-cfg + catalog DB entry"
if [[ -n "$TOKEN" ]]; then ok "using preset TOKEN"; else
  parse "$(api POST /auth/login "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}")"
  [[ "$STATUS" == 200 ]] || { no "login $STATUS"; echo "$BODY"|rd; exit 1; }
  TOKEN=$(printf '%s' "$BODY"|jq -r '.data.token'); ok "admin login"
fi
# Resolve the target the TENANT CLASS ACTUALLY WRITES TO, not the first config
# flagged `active`. Those are different things, and picking the wrong one is
# worse than skipping: capture routes by CLASS through the backup-rclone-shim
# and ignores any other target, so the suite would exercise a store that never
# receives the data and could pass while the real path is broken.
#
# Observed on DEV — the bound target was not the active one:
#   c7d5b8b4  active=False  <- bound to system+tenant+mail  (the real target)
#   ca4bfbef  active=True   <- bound to nothing
# The old selector chose ca4bfbef, and when no config carried active=true it
# skipped with a message blaming the class assignment it had never queried.
#
# Same resolution integration-migration-e2e.sh already documents. Falls back to
# first-active only when the shim reports no binding (local/dev, no class
# routing).
CFG="$(api GET /admin/backup-rclone-shim/assignments '' "$TOKEN" | sed '$d' | _backup_class_target tenant)"
if [[ -z "$CFG" || "$CFG" == UNKNOWN || "$CFG" == null ]]; then
  parse "$(api GET /admin/backup-configs '' "$TOKEN")"
  CFG=$(printf '%s' "$BODY"|jq -r '.data[]|select(.active==true or .isActive==true)|.id'|head -1)
fi
# An add-on DB needs real quota — the Starter plan (0.25 CPU / 0.25Gi) is too
# small for MariaDB + file-manager. Default to a mid plan; fall back to the
# largest-memory plan available.
PLAN_ID=$(api GET /plans '' "$TOKEN"|sed '$d'|jq -r --arg n "${DB_PLAN:-Premium}" '.data[]|select(.name==$n).id'|head -1)
[[ -n "$PLAN_ID" ]] || PLAN_ID=$(api GET /plans '' "$TOKEN"|sed '$d'|jq -r '.data|sort_by(.memory_limit // .memoryLimit // 0)|last|.id')
REGION_ID=$(api GET /regions '' "$TOKEN"|sed '$d'|jq -r '.data[0].id')
# a MariaDB catalog entry (fall back to any database engine)
parse "$(api GET '/catalog?type=database&limit=200' '' "$TOKEN")"
ENTRY=$(printf '%s' "$BODY"|jq -r '.data[]|select(.code=="mariadb" or .runtime=="mariadb")|.id'|head -1)
[[ -n "$ENTRY" ]] || ENTRY=$(printf '%s' "$BODY"|jq -r '.data[]|select(.runtime=="mysql" or .runtime=="mariadb")|.id'|head -1)
[[ -n "$CFG" && -n "$PLAN_ID" && -n "$REGION_ID" && -n "$ENTRY" ]] || { no "missing cfg/plan/region/db-catalog-entry"; exit 1; }
ok "cfg=$CFG db-catalog-entry=$ENTRY"

cyn "1. create probe tenant + provision"
parse "$(api POST /tenants "{\"name\":\"DR DB REC $STAMP\",\"primary_email\":\"drdbrec-$STAMP@example.test\",\"plan_id\":\"$PLAN_ID\",\"region_id\":\"$REGION_ID\",\"storage_tier\":\"local\"}" "$TOKEN")"
[[ "$STATUS" =~ ^20 ]] || { no "tenant create $STATUS"; echo "$BODY"|rd; exit 1; }
TENANT_ID=$(printf '%s' "$BODY"|jq -r '.data.id')
api POST "/admin/tenants/$TENANT_ID/provision" '{}' "$TOKEN" >/dev/null 2>&1 || true
st=""; for i in $(seq 1 80); do st=$(api GET "/tenants/$TENANT_ID" '' "$TOKEN"|sed '$d'|jq -r '.data.status'); [[ "$st" == active ]] && break; sleep 3; done
[[ "$st" == active ]] || { no "tenant not active ($st)"; exit 1; }
NS=$(api GET "/tenants/$TENANT_ID" '' "$TOKEN"|sed '$d'|jq -r '.data.kubernetesNamespace')
ok "tenant=$TENANT_ID ns=$NS active"

cyn "2. deploy add-on MariaDB + wait ready"
parse "$(api POST "/tenants/$TENANT_ID/deployments" "{\"catalog_entry_id\":\"$ENTRY\",\"name\":\"drrecmaria\",\"cpu_request\":\"0.5\",\"memory_request\":\"512Mi\"}" "$TOKEN")"
[[ "$STATUS" =~ ^20 ]] || { no "deployment create $STATUS"; echo "$BODY"|rd; exit 1; }
DEP_ID=$(printf '%s' "$BODY"|jq -r '.data.id'); DEP_NAME=$(printf '%s' "$BODY"|jq -r '.data.name // "drrecmaria"')
ok "deployment=$DEP_ID name=$DEP_NAME"
dst=""; for i in $(seq 1 80); do dst=$(api GET "/tenants/$TENANT_ID/deployments/$DEP_ID" '' "$TOKEN"|sed '$d'|jq -r '.data.status'); [[ "$dst" == running ]] && break; sleep 4; done
[[ "$dst" == running ]] || { no "deployment not running ($dst)"; ssh_node "kubectl -n $NS get pods" </dev/null|rd; exit 1; }
DB_POD=""; for i in $(seq 1 30); do DB_POD=$(ssh_node "kubectl -n $NS get pod -l app=$DEP_NAME --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}'" </dev/null 2>/dev/null||true); [[ -n "$DB_POD" ]] && break; sleep 4; done
[[ -n "$DB_POD" ]] || { no "no running DB pod"; exit 1; }
DB_CONTAINER=$(ssh_node "kubectl -n $NS get pod $DB_POD -o jsonpath='{.spec.containers[0].name}'" </dev/null 2>/dev/null)
# wait for the server to accept connections (data-dir init on first start)
RDY=""; for i in $(seq 1 30); do db_sql "SELECT 1" >/dev/null 2>&1 && { RDY=1; break; }; sleep 5; done
[[ -n "$RDY" ]] || { no "DB never accepted connections"; exit 1; }; ok "DB pod=$DB_POD container=$DB_CONTAINER ready"

cyn "3. seed a known table ($ROWS rows)"
db_sql "CREATE DATABASE IF NOT EXISTS drdata; CREATE TABLE IF NOT EXISTS drdata.t (id INT PRIMARY KEY); DELETE FROM drdata.t;" >/dev/null
db_sql "$(for i in $(seq 1 "$ROWS"); do printf 'INSERT INTO drdata.t VALUES (%d);' "$i"; done)" >/dev/null
SEEDED=$(db_sql "SELECT COUNT(*) FROM drdata.t" 2>/dev/null | tr -d '[:space:]')
[[ "$SEEDED" == "$ROWS" ]] || { no "seed mismatch: $SEEDED != $ROWS"; exit 1; }; ok "seeded drdata.t = $SEEDED rows"

cyn "4. capture whole-client bundle (files+config) offsite"
parse "$(api POST /admin/tenant-bundles "{\"tenantId\":\"$TENANT_ID\",\"targetConfigId\":\"$CFG\",\"async\":true,\"components\":{\"files\":true,\"mailboxes\":false,\"config\":true,\"secrets\":false}}" "$TOKEN")"
[[ "$STATUS" =~ ^20 ]] || { no "bundle create $STATUS"; echo "$BODY"|rd; exit 1; }
BID=$(printf '%s' "$BODY"|jq -r '.data.bundleId // .data.id')
BST=timeout; for i in $(seq 1 150); do
  parse "$(api GET "/admin/tenant-bundles/$BID" '' "$TOKEN")"; s=$(printf '%s' "$BODY"|jq -r '.data.status // empty')
  [[ "$s" == completed || "$s" == partial || "$s" == failed ]] && { BST="$s"; break; }; sleep 4
done
[[ "$BST" == completed ]] || { no "bundle terminal=$BST"; printf '%s' "$BODY"|jq -r '.data.components[]?|"    \(.component) \(.status) \(.lastError//"")"'|rd; exit 1; }
ok "bundle $BID completed (files+config)"

cyn "5. SIMULATE LOSS: delete the tenant namespace (the database's pod, volume and data)"
ssh_node "kubectl delete ns $NS --wait=false" </dev/null 2>&1 | rd || true
gone=""; for i in $(seq 1 60); do ssh_node "kubectl get ns $NS" </dev/null >/dev/null 2>&1 || { gone=1; break; }; sleep 3; done
[[ -n "$gone" ]] && ok "namespace $NS deleted" || { no "namespace $NS not deleted"; exit 1; }

cyn "6. RECOVER (reconcile:true — the tenant row survived, its namespace did not)"
T0=$(date +%s)
parse "$(api POST "/admin/dr/tenants/$TENANT_ID/recover" "{\"bundleId\":\"$BID\",\"reconcile\":true}" "$TOKEN")"
[[ "$STATUS" =~ ^20 ]] || { no "recover route $STATUS"; echo "$BODY"|rd; exit 1; }
RST=$(printf '%s' "$BODY"|jq -r '.data.status // empty')
DCID=$(printf '%s' "$BODY"|jq -r '.data.databasesCartId // empty')
echo "  recover answered in $(( $(date +%s) - T0 )) s: status=$RST databasesCartId=${DCID:-none}"
printf '%s' "$BODY"|jq -r '.data.residualGaps[]?|"    gap: \(.)"'|rd
[[ "$RST" == "done" ]] && ok "recovery done" || no "recovery status=$RST"
# Without one (a release before 2026.12.8) the rows below show what came back.
if [[ -n "$DCID" ]]; then
  ok "the databases were restored in a cart of their own, after the redeploy"
  parse "$(api GET "/admin/restores/carts/$DCID" '' "$TOKEN")"
  printf '%s' "$BODY"|jq -r '.data.items[]?|"    \(.type) \(.status): \(.progressMessage // .lastError // "")"'|rd
  DIST=$(printf '%s' "$BODY"|jq -r '[.data.items[]?|select(.type=="databases-by-id")][0].status // empty')
  [[ "$DIST" == "done" ]] && ok "databases-by-id item done" || no "databases-by-id item status=${DIST:-missing}"
else
  no "no databases cart in the recover response"
  CID=$(printf '%s' "$BODY"|jq -r '.data.cartId // empty')
  parse "$(api GET "/admin/restores/carts/$CID" '' "$TOKEN")"
  printf '%s' "$BODY"|jq -r '.data.items[]?|"    first cart: \(.type) \(.status): \(.progressMessage // .lastError // "")"'|rd
fi

cyn "7. ASSERT the database is back"
dst=""; for i in $(seq 1 40); do dst=$(api GET "/tenants/$TENANT_ID/deployments/$DEP_ID" '' "$TOKEN"|sed '$d'|jq -r '.data.status'); [[ "$dst" == running ]] && break; sleep 5; done
[[ "$dst" == running ]] && ok "instance running again" || no "instance status=$dst"
AST=$(api GET "/tenants/$TENANT_ID/deployments/$DEP_ID/credentials" '' "$TOKEN"|sed '$d'|jq -r '.data.adminAccountStatus // empty')
[[ "$AST" == ready ]] && ok "its administrator account is ready" || no "administrator account status=${AST:-?}"
DB_POD=""; for i in $(seq 1 30); do DB_POD=$(ssh_node "kubectl -n $NS get pod -l app=$DEP_NAME --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}'" </dev/null 2>/dev/null||true); [[ -n "$DB_POD" ]] && break; sleep 4; done
GOT=$(db_sql "SELECT COUNT(*) FROM drdata.t" 2>/dev/null|tr -d '[:space:]')
[[ "$GOT" == "$ROWS" ]] && ok "DB: drdata.t has its $GOT rows again (== $ROWS)" || no "DB: drdata.t = ${GOT:-?}, expected $ROWS"

cyn "RESULT: PASS=$pass FAIL=$fail"
[[ "$fail" == 0 ]] && { grn "DATABASE DR RECOVER: GREEN"; exit 0; } || { red "DATABASE DR RECOVER: $fail failure(s)"; exit 1; }
