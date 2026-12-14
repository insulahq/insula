#!/usr/bin/env bash
# integration-dr-tenant-restore-e2e.sh
#
# End-to-end tenant DR recovery from an offsite bundle, driving the
# one-button orchestrator `POST /api/v1/admin/dr/tenants/:id/recover`.
#
# Flow (self-provisioning probe tenant, non-destructive to real tenants):
#   1. Create probe tenant; seed a known website file (SHA recorded) AND a
#      mailbox with N marked messages.
#   2. Capture a whole-client bundle (files+mailboxes+config) offsite; assert
#      status == completed (NEVER partial).
#   3. Simulate cluster data loss: delete the tenant namespace (files gone)
#      and destroy all mailbox messages (mail gone); assert both are gone.
#   4. Recover from the offsite bundle via the DR orchestrator route; poll the
#      restore cart to `done`.
#   5. Assert USER-VISIBLE recovery: website file SHA256 matches the original,
#      and the mailbox message count is restored.
#   6. Teardown: delete the probe tenant.
#
# Registry tier: manual (destructive to its OWN probe tenant only; needs an
# offsite BackupStore + the mail stalwart-probe machinery). Run against staging.
#
# USAGE:
#   ADMIN_HOST=https://admin.<apex> ADMIN_PASSWORD=<pw> \
#   SSH_HOST=root@<node> SSH_KEY=~/hosting-platform.key PLATFORM_DOMAIN=<apex> \
#   ./scripts/integration-dr-tenant-restore-e2e.sh
# (or: source scripts/integration.env first)
# Preconditions + apex resolution (require_backup_class_or_skip, resolve_platform_apex).
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/integration-env.sh"
set -uo pipefail
: "${ADMIN_HOST:?set ADMIN_HOST or source scripts/integration.env}"

# A cluster with no backup target bound to this class cannot run the suite.
# Report SKIPPED instead of a wall of red assertions (: twelve
# suites went red on a fresh cluster purely because nothing was bound).
require_backup_class_or_skip tenant
: "${ADMIN_EMAIL:=admin@${PLATFORM_DOMAIN:?}}"
: "${SSH_HOST:?}" "${PLATFORM_DOMAIN:?}"
# TOKEN may be preset (e.g. an out-of-band minted admin JWT when /auth/login is
# unavailable); otherwise ADMIN_PASSWORD is required for the login below.
[[ -n "${TOKEN:-}" ]] || : "${ADMIN_PASSWORD:?set ADMIN_PASSWORD, or export a preset TOKEN}"
SSH_KEY="${SSH_KEY:-$HOME/hosting-platform.key}"
NODE="$SSH_HOST"
COUNT="${MAIL_COUNT:-15}"
STAMP=$(date +%s)
DOMAIN="drtr-$STAMP.net"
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
fm_exec(){ ssh_node "kubectl -n $NS exec '$FM_POD' -c file-manager -- sh -c '$1'" </dev/null; }
wait_ns_gone(){ for i in $(seq 1 40); do ssh_node "kubectl get ns $NS" </dev/null >/dev/null 2>&1 || return 0; sleep 3; done; return 1; }
wait_ns(){ for i in $(seq 1 60); do ssh_node "kubectl get ns $NS" </dev/null >/dev/null 2>&1 && return 0; sleep 3; done; return 1; }
wait_pvc(){ for i in $(seq 1 80); do [[ "$(ssh_node "kubectl -n $NS get pvc ${NS}-storage -o jsonpath='{.status.phase}'" </dev/null 2>/dev/null||true)" == Bound ]] && return 0; sleep 3; done; return 1; }
wait_wl_pod(){ for i in $(seq 1 45); do [[ -n "$(ssh_node "kubectl -n $NS get pod -l app=$1 --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}'" </dev/null 2>/dev/null||true)" ]] && return 0; sleep 4; done; return 1; }
ensure_fm(){ api POST "/tenants/$TENANT_ID/files/start" '{}' "$TOKEN" >/dev/null 2>&1 || true
  for i in $(seq 1 30); do ssh_node "kubectl -n $NS get deploy file-manager" </dev/null >/dev/null 2>&1 && break
    api POST "/tenants/$TENANT_ID/files/start" '{}' "$TOKEN" >/dev/null 2>&1 || true; sleep 4; done
  ssh_node "kubectl -n $NS rollout status deploy/file-manager --timeout=200s" </dev/null >/dev/null 2>&1 || return 1
  FM_POD=""; for i in $(seq 1 20); do FM_POD=$(ssh_node "kubectl -n $NS get pod -l app=file-manager --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}'" </dev/null 2>/dev/null||true); [[ -n "$FM_POD" ]] && break; sleep 3; done
  [[ -n "$FM_POD" ]]; }
force_reconcile(){ api POST /admin/mail/stalwart-reprovision '{}' "$TOKEN" >/dev/null 2>&1 || true; }

# JMAP op in the mail probe pod (master-proxy impersonation of TEST_ADDR): count | destroy
jmap_op(){ local op="$1"
ssh_node "kubectl -n mail exec -i stalwart-probe -- env ADDR='$TEST_ADDR' OP='$op' python3 - " <<'PY'
import base64,json,os,urllib.request,urllib.error
ADDR=os.environ["ADDR"]; OP=os.environ["OP"]; pw=os.environ["STALWART_MASTER_PASSWORD"]
EP="http://stalwart-mgmt.mail.svc.cluster.local:8080/.well-known/jmap"
auth="Basic "+base64.b64encode(f"{ADDR}%master@local.host:{pw}".encode()).decode()
def http(u,m="GET",b=None):
    r=urllib.request.Request(u,data=b,method=m); r.add_header("Authorization",auth)
    if b is not None: r.add_header("Content-Type","application/json")
    try:
        with urllib.request.urlopen(r,timeout=60) as x: return x.status,x.read()
    except urllib.error.HTTPError as e: return e.code,(e.read() if hasattr(e,'read') else b'')
st,body=http(EP)
if st!=200: print("ERR session %s"%st); raise SystemExit(1)
s=json.loads(body); from urllib.parse import urlsplit,urlunsplit
api=urlunsplit((urlsplit(EP).scheme,urlsplit(EP).netloc,urlsplit(s["apiUrl"]).path,'',''))
acct=next(a for a,i in s["accounts"].items() if "urn:ietf:params:jmap:mail" in i.get("accountCapabilities",{}))
ids=[]; pos=0
while True:
    rsp=http(api,"POST",json.dumps({"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail"],"methodCalls":[["Email/query",{"accountId":acct,"position":pos,"limit":200,"calculateTotal":False},"0"]]}).encode())
    got=json.loads(rsp[1])["methodResponses"][0][1].get("ids",[])
    if not got: break
    ids+=got; pos+=len(got)
    if len(got)<200: break
if OP=="count": print("COUNT=%d"%len(ids))
elif OP=="destroy":
    if ids:
        rsp=http(api,"POST",json.dumps({"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail"],"methodCalls":[["Email/set",{"accountId":acct,"destroy":ids},"0"]]}).encode())
        print("DESTROYED=%d"%len(json.loads(rsp[1])["methodResponses"][0][1].get("destroyed",[])))
    else: print("DESTROYED=0")
PY
}
jcount(){ jmap_op count | grep -oE 'COUNT=[0-9]+' | cut -d= -f2; }

TENANT_ID=""; NS=""; TEST_ADDR=""
cleanup(){ [[ -n "$TENANT_ID" ]] && { cyn "TEARDOWN: delete probe tenant $TENANT_ID"; api DELETE "/tenants/$TENANT_ID" '' "$TOKEN" >/dev/null 2>&1 || true; }; }
trap cleanup EXIT

cyn "0. login + resolve plan/region/backup-cfg + probe pod"
if [[ -n "${TOKEN:-}" ]]; then
  ok "using preset TOKEN (login skipped)"
else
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
[[ -n "$CFG" ]] || CFG=$(printf '%s' "$BODY"|jq -r '.data[]|select(.name|test("s3";"i"))|.id'|head -1)
api POST "/admin/backup-configs/$CFG/activate" '{}' "$TOKEN" >/dev/null
PLAN_ID=$(api GET /plans '' "$TOKEN"|sed '$d'|jq -r '.data[]|select(.name=="Starter").id'|head -1)
REGION_ID=$(api GET /regions '' "$TOKEN"|sed '$d'|jq -r '.data[0].id')
[[ -n "$CFG" && -n "$PLAN_ID" && -n "$REGION_ID" ]] || { no "missing cfg/plan/region"; exit 1; }
ok "cfg=$CFG plan+region resolved"
# Reuse the probe pod only while it is Running AND holds the current master
# password; otherwise delete it and apply a fresh one. A finished pod
# (restartPolicy:Never, sleep ended → Succeeded) can't be exec'd into, and
# `kubectl apply` won't recreate it. The password comes from an env var, read
# once at pod start: after a master-user rotation (the master-user-rotation
# suite runs one) every JMAP call failed, and the mailbox read as "never
# JMAP-reachable".
probe_current(){ ssh_node "bash -s" <<'REMOTE' 2>/dev/null
kubectl -n mail get pod stalwart-probe -o jsonpath='{.status.phase}' 2>/dev/null | grep -q Running || exit 1
have=$(kubectl -n mail exec stalwart-probe -- sh -c 'printf %s "$STALWART_MASTER_PASSWORD"' 2>/dev/null | sha256sum)
want=$(kubectl -n mail get secret mail-secrets -o jsonpath='{.data.STALWART_MASTER_PASSWORD}' | base64 -d | sha256sum)
[ "$have" = "$want" ]
REMOTE
}
probe_current || \
ssh_node "kubectl -n mail delete pod stalwart-probe --ignore-not-found --wait=true >/dev/null 2>&1; cat <<'EOF' | kubectl apply -f - >/dev/null; kubectl -n mail wait --for=condition=ready pod/stalwart-probe --timeout=120s
apiVersion: v1
kind: Pod
metadata: {name: stalwart-probe, namespace: mail}
spec:
  restartPolicy: Never
  containers:
  - name: c
    image: ghcr.io/insulahq/insula/tenant-backup-tools:latest
    command: [\"sh\",\"-c\",\"sleep 7200\"]
    env:
    - {name: STALWART_MASTER_PASSWORD, valueFrom: {secretKeyRef: {name: mail-secrets, key: STALWART_MASTER_PASSWORD}}}
    resources: {requests: {cpu: 100m, memory: 128Mi}, limits: {cpu: 500m, memory: 512Mi}}
EOF" </dev/null 2>&1 | rd
[[ "$(ssh_node "kubectl -n mail get pod stalwart-probe -o jsonpath='{.status.phase}'" </dev/null 2>/dev/null)" == Running ]] || { no "stalwart-probe not Running"; exit 1; }
ok "stalwart-probe ready"

cyn "1. create probe tenant + provision"
parse "$(api POST /tenants "{\"name\":\"DR TR $STAMP\",\"primary_email\":\"drtr-$STAMP@example.test\",\"plan_id\":\"$PLAN_ID\",\"region_id\":\"$REGION_ID\",\"storage_tier\":\"local\"}" "$TOKEN")"
[[ "$STATUS" =~ ^20 ]] || { no "tenant create $STATUS"; echo "$BODY"|rd; exit 1; }
TENANT_ID=$(printf '%s' "$BODY"|jq -r '.data.id')
api POST "/admin/tenants/$TENANT_ID/provision" '{}' "$TOKEN" >/dev/null 2>&1 || true
st=""; for i in $(seq 1 80); do st=$(api GET "/tenants/$TENANT_ID" '' "$TOKEN"|sed '$d'|jq -r '.data.status'); [[ "$st" == active ]] && break; sleep 3; done
[[ "$st" == active ]] || { no "tenant not active ($st)"; exit 1; }
# ADR-036 subscription gate(migration 0078, shipped in 6ac21ae7):
# custom containers are DENIED unless the tenant's plan allows them or a
# per-tenant override is set — otherwise POST /custom-deployments returns
# 403 CUSTOM_CONTAINERS_NOT_IN_PLAN and the WORKLOAD-redeploy leg below can
# never be seeded. Use the PER-TENANT override (not a plan edit) so no shared
# plan is mutated for the other suites sharing this cluster. Request key is
# snake_case, matching scripts/integration-custom-deployments.sh.
if ! api PATCH "/tenants/$TENANT_ID" '{"allow_custom_containers_override":true}' "$TOKEN" >/dev/null 2>&1; then
  echo "  ! could not set allow_custom_containers_override on $TENANT_ID — the workload leg will 403"
fi
NS=$(api GET "/tenants/$TENANT_ID" '' "$TOKEN"|sed '$d'|jq -r '.data.kubernetesNamespace')
ok "tenant=$TENANT_ID ns=$NS active"

cyn "2. seed FILES (known website) + MAIL (mailbox + $COUNT messages)"
wait_pvc || { no "storage PVC not bound"; exit 1; }
ensure_fm || { no "file-manager not ready"; exit 1; }
MARK="DRTR-$STAMP-$(head -c8 /dev/urandom|od -An -tx1|tr -d ' ')"
fm_exec "mkdir -p /data/site; printf '%s' '$MARK' > /data/site/index.html; sync"
ORIG_SHA=$(fm_exec "sha256sum /data/site/index.html"|awk '{print $1}')
ok "seeded site/index.html sha=$ORIG_SHA"
# mail: domain -> email enable -> mailbox
DID=$(api POST "/tenants/$TENANT_ID/domains" "{\"domain_name\":\"$DOMAIN\",\"dns_mode\":\"primary\"}" "$TOKEN"|sed '$d'|jq -r '.data.id // empty')
ENABLE_RESP=$(api POST "/tenants/$TENANT_ID/email/domains/$DID/enable" '{}' "$TOKEN"|sed '$d')
EDID=$(printf '%s' "$ENABLE_RESP"|jq -r '.data.id // empty')
[[ -n "$EDID" && "$EDID" != null ]] || { no "email-domain enable failed"; exit 1; }
# If enable didn't synchronously create the Stalwart x:Domain (stalwartDomainId
# null), mailbox-create DEFERS the JMAP principal to the 5-min principals-sync
# reconciler (mailboxes/service.ts) yet still returns success — so the mailbox
# isn't JMAP-reachable in a short window (the rc.32 full-run flake). Note it; the
# extended poll below (>2x the reconciler interval) covers the deferred case.
SDID=$(printf '%s' "$ENABLE_RESP"|jq -r '.data.stalwartDomainId // empty')
[[ -n "$SDID" && "$SDID" != null ]] || echo "  ! enable returned stalwartDomainId=null — JMAP principal deferred to the 5-min reconciler; extended poll engaged"
MBX=$(api POST "/tenants/$TENANT_ID/email/domains/$EDID/mailboxes" '{"local_part":"dr-probe"}' "$TOKEN"|sed '$d'|jq -r '.data.id // empty')
[[ -n "$MBX" && "$MBX" != null ]] || { no "mailbox create failed"; exit 1; }
TEST_ADDR="dr-probe@$DOMAIN"
# Poll ~600s (>2x the 5-min principals-sync interval) so a DEFERRED principal
# reliably materializes; the old 300s window == the reconciler interval → a coin flip.
RDY=""; for i in $(seq 1 40); do c=$(jcount 2>/dev/null); [[ -n "$c" ]] && { RDY=1; break; }; force_reconcile; sleep 15; done
[[ -n "$RDY" ]] || { no "mailbox never JMAP-reachable"; exit 1; }
ssh_node "kubectl -n mail exec stalwart-probe -- /usr/local/bin/jmap-seed.py --endpoint http://stalwart-mgmt.mail.svc.cluster.local:8080 --account-address $TEST_ADDR --master-user master@local.host --auth-pass-env STALWART_MASTER_PASSWORD --count $COUNT --marker $MARK --flagged-every-n 5" </dev/null 2>&1 | tail -2 | rd
SEED=$(jcount); [[ "$SEED" -ge "$COUNT" ]] || { no "mail seed short: $SEED<$COUNT"; exit 1; }
ok "seeded mailbox $TEST_ADDR ($SEED messages)"
# workload: a simple public-image custom deployment so the recover reconcile's
# WORKLOAD-redeploy path is exercised end-to-end (config captures the deployments
# row + customSpec; the recover re-deploys it into the re-created namespace).
WLNAME="drwl-$STAMP"
# Keep the raw response: a bare "workload create failed" is unactionable, and
# this call has several plausible non-obvious rejections (subscription gate on
# custom containers, ResourceQuota too small for the image's requests, image
# policy). Echo the envelope's error code/message on failure.
WL_RESP=$(api POST "/tenants/$TENANT_ID/custom-deployments" "{\"mode\":\"simple\",\"name\":\"$WLNAME\",\"image\":\"nginx:1.27-alpine\",\"ports\":[{\"containerPort\":80,\"name\":\"http\",\"protocol\":\"TCP\",\"exposeAsService\":true,\"ingressEligible\":true}]}" "$TOKEN")
WL_CODE=$(printf '%s' "$WL_RESP"|tail -1)
WLID=$(printf '%s' "$WL_RESP"|sed '$d'|jq -r '.data.id // empty')
[[ -n "$WLID" && "$WLID" != null ]] || {
  no "workload create failed (HTTP $WL_CODE): $(printf '%s' "$WL_RESP"|sed '$d'|jq -c '.error // .' 2>/dev/null|head -c 400)"
  exit 1; }
wait_wl_pod "$WLNAME" && ok "seeded workload $WLNAME (nginx pod Running)" || { no "workload pod never Running before capture"; exit 1; }
# Attach a registry pull credential so the config capture/restore of the
# envelope-encrypted PAT (custom_deployment_image_credentials) is exercised.
# nginx is public, so a placeholder ghcr.io credential doesn't block the pull.
SEED_CRED4="wxyz"
api PUT "/tenants/$TENANT_ID/custom-deployments/$WLID/pull-credentials" "{\"registry_host\":\"ghcr.io\",\"username\":\"dr-probe\",\"token\":\"drpat-$STAMP-$SEED_CRED4\"}" "$TOKEN" >/dev/null 2>&1
CRED4=$(api GET "/tenants/$TENANT_ID/custom-deployments/$WLID/pull-credentials" '' "$TOKEN"|sed '$d'|jq -r '.data.tokenLastFour // empty' 2>/dev/null)
[[ "$CRED4" == "$SEED_CRED4" ]] && ok "seeded pull credential (last-four $CRED4)" || echo "  (pull-credential seed skipped: last-four='$CRED4')"

cyn "3. capture whole-client bundle (files+mailboxes+config) offsite"
parse "$(api POST /admin/tenant-bundles "{\"tenantId\":\"$TENANT_ID\",\"targetConfigId\":\"$CFG\",\"async\":true,\"components\":{\"files\":true,\"mailboxes\":true,\"config\":true,\"secrets\":false}}" "$TOKEN")"
[[ "$STATUS" =~ ^20 ]] || { no "bundle create $STATUS"; echo "$BODY"|rd; exit 1; }
BID=$(printf '%s' "$BODY"|jq -r '.data.bundleId // .data.id')
BST=timeout; for i in $(seq 1 120); do
  parse "$(api GET "/admin/tenant-bundles/$BID" '' "$TOKEN")"; s=$(printf '%s' "$BODY"|jq -r '.data.status // empty')
  [[ "$s" == completed || "$s" == partial || "$s" == failed ]] && { BST="$s"; break; }; sleep 3
done
[[ "$BST" == completed ]] || { no "bundle terminal=$BST (expected completed)"; printf '%s' "$BODY"|jq -r '.data.components[]?|"    \(.component) \(.status) \(.lastError//"")"'|rd; exit 1; }
ok "bundle $BID completed (files+mailboxes+config)"

cyn "4. SIMULATE LOSS"
if [[ -n "${RECREATE:-}" ]]; then
  # S4 deleted-client case: delete the WHOLE tenant (row + config + namespace).
  jmap_op destroy >/dev/null 2>&1 || true
  api DELETE "/tenants/$TENANT_ID" '' "$TOKEN" >/dev/null 2>&1 || true
  gone=""; for i in $(seq 1 80); do [[ "$(api GET "/tenants/$TENANT_ID" '' "$TOKEN"|tail -n1)" == 404 ]] && { gone=1; break; }; sleep 3; done
  [[ -n "$gone" ]] && ok "tenant $TENANT_ID DELETED (row+config gone)" || { no "tenant row not deleted"; exit 1; }
  # Same-cluster race: the tenant-delete removes the namespace ASYNC. Wait for it
  # to FULLY terminate before recover re-provisions the same-named ns (a true
  # cross-cluster recover onto a fresh cluster never hits this).
  wait_ns_gone && ok "namespace $NS fully terminated" || { no "namespace $NS still terminating (would block re-provision)"; exit 1; }
else
  ssh_node "kubectl delete ns $NS --wait=false" </dev/null 2>&1|rd || true
  wait_ns_gone && ok "namespace $NS deleted (files+PVC gone)" || { no "namespace not deleted"; exit 1; }
  jmap_op destroy | rd
  [[ "$(jcount)" == 0 ]] && ok "mailbox emptied (mail gone)" || { no "mailbox not emptied"; exit 1; }
fi

cyn "5. RECOVER from offsite bundle via DR orchestrator route"
RARGS="\"bundleId\":\"$BID\""
# G2: when TARGET_NODE is set, ask the recover route to place the tenant there.
[[ -n "${TARGET_NODE:-}" ]] && { RARGS="$RARGS,\"targetNode\":\"$TARGET_NODE\""; echo "  targetNode=$TARGET_NODE"; }
# Node-loss (non-recreate): the tenant row survived but its namespace was lost, so
# FORCE the post-restore reconcile to rebuild ingress + DKIM + workloads. The
# recreate path auto-reconciles, so the flag is only needed here.
[[ -z "${RECREATE:-}" ]] && { RARGS="$RARGS,\"reconcile\":true"; echo "  reconcile=true (node-loss)"; }
RBODY="{$RARGS}"
parse "$(api POST "/admin/dr/tenants/$TENANT_ID/recover" "$RBODY" "$TOKEN")"
[[ "$STATUS" =~ ^20 ]] || { no "recover route $STATUS"; echo "$BODY"|rd; exit 1; }
CID=$(printf '%s' "$BODY"|jq -r '.data.cartId // .data.id // empty')
[[ -n "$CID" ]] || { no "recover: no cartId in response: $BODY"; exit 1; }
ok "recover started (cart=$CID, provisioned=$(printf '%s' "$BODY"|jq -r '.data.provisioned // "?"'), recreated=$(printf '%s' "$BODY"|jq -r '.data.recreated // "?"'))"
# Capture the post-restore reconcile report BEFORE the cart-poll loop overwrites BODY.
RECON=$(printf '%s' "$BODY"|jq -c '.data.reconcile // empty')
if [[ -n "${RECREATE:-}" ]]; then
  REC=$(printf '%s' "$BODY"|jq -r '.data.recreated // false')
  [[ "$REC" == true ]] && ok "re-create: tenant re-created from bundle (recreated=true)" || no "re-create: recreated=$REC (expected true)"
fi
CST=timeout; for i in $(seq 1 150); do
  parse "$(api GET "/admin/restores/carts/$CID" '' "$TOKEN")"; s=$(printf '%s' "$BODY"|jq -r '.data.status // empty')
  [[ "$s" == done || "$s" == failed ]] && { CST="$s"; break; }; sleep 4
done
[[ "$CST" == done ]] || { no "restore cart terminal=$CST"; printf '%s' "$BODY"|jq -r '.data.items[]?|"    \(.type) \(.status) \(.lastError//.progressMessage//"")"'|rd; exit 1; }
ok "restore cart done"

cyn "6. ASSERT user-visible recovery"
if [[ -n "${RECREATE:-}" ]]; then
  st2=""; for i in $(seq 1 60); do st2=$(api GET "/tenants/$TENANT_ID" '' "$TOKEN"|sed '$d'|jq -r '.data.status // empty'); [[ "$st2" == active ]] && break; sleep 3; done
  [[ "$st2" == active ]] && ok "re-create: tenant $TENANT_ID is back + active (original id preserved)" || no "re-create: tenant not active after recover ($st2)"
  NS=$(api GET "/tenants/$TENANT_ID" '' "$TOKEN"|sed '$d'|jq -r '.data.kubernetesNamespace')
  # Private-image PAT: the credential row is cascade-dropped with the tenant and
  # must be restored by the config component (else a private-image workload can't
  # redeploy). Assert the encrypted PAT round-tripped (same-cluster re-create).
  if [[ "$CRED4" == "$SEED_CRED4" ]]; then
    GOT4=$(api GET "/tenants/$TENANT_ID/custom-deployments/$WLID/pull-credentials" '' "$TOKEN"|sed '$d'|jq -r '.data.tokenLastFour // empty' 2>/dev/null)
    [[ "$GOT4" == "$SEED_CRED4" ]] && ok "CREDENTIAL: pull credential restored (last-four $GOT4)" || no "CREDENTIAL: pull credential not restored (want $SEED_CRED4, got '$GOT4')"
  fi
fi
wait_ns && wait_pvc && ensure_fm || { no "file-manager not back after recover"; exit 1; }
# Post-restore reconcile — runs on the RECREATE path (auto) AND the node-loss path
# (reconcile:true forced above). Assert the recover auto-closed the platform-side
# gaps: ingress rebuilt, mail DKIM re-signed, workloads redeployed + pod Running.
if [[ -n "$RECON" ]]; then
  RING=$(printf '%s' "$RECON"|jq -r '.ingress'); RDK=$(printf '%s' "$RECON"|jq -r '.mail.dkimRegenerated'); RMF=$(printf '%s' "$RECON"|jq -r '.mail.failed')
  RWR=$(printf '%s' "$RECON"|jq -r '.workloads.redeployed'); RWF=$(printf '%s' "$RECON"|jq -r '.workloads.failed')
  [[ "$RING" != failed ]] && ok "RECONCILE: ingress=$RING (not failed)" || no "RECONCILE: ingress reconcile failed"
  [[ "${RDK:-0}" -ge 1 && "${RMF:-0}" -eq 0 ]] && ok "RECONCILE: mail DKIM re-signed $RDK domain(s), 0 failed" || no "RECONCILE: mail dkim=$RDK failed=$RMF"
  [[ "${RWR:-0}" -ge 1 && "${RWF:-0}" -eq 0 ]] && ok "RECONCILE: workloads redeployed=$RWR, 0 failed" || no "RECONCILE: workloads redeployed=$RWR failed=$RWF"
  wait_wl_pod "$WLNAME" && ok "WORKLOAD: $WLNAME redeployed + pod Running after recover" || no "WORKLOAD: $WLNAME pod not Running after recover"
else
  no "RECONCILE: no reconcile report in recover response (expected on recreate OR reconcile:true)"
fi
GOT_SHA=$(fm_exec "sha256sum /data/site/index.html 2>/dev/null"|awk '{print $1}')
[[ "$GOT_SHA" == "$ORIG_SHA" ]] && ok "FILES: site/index.html SHA matches ($GOT_SHA)" || no "FILES: SHA mismatch want=$ORIG_SHA got=$GOT_SHA"
sleep 5; RCOUNT=$(jcount 2>/dev/null || echo 0)
[[ "${RCOUNT:-0}" -ge "$COUNT" ]] && ok "MAIL: $RCOUNT messages restored (>= $COUNT)" || no "MAIL: only $RCOUNT restored (want >= $COUNT)"
# G2: assert the recovered tenant's file-manager landed on the requested node.
if [[ -n "${TARGET_NODE:-}" ]]; then
  FMNODE=$(ssh_node "kubectl -n $NS get pod -l app=file-manager --field-selector=status.phase=Running -o jsonpath='{.items[0].spec.nodeName}'" </dev/null 2>/dev/null)
  [[ "$FMNODE" == "$TARGET_NODE" ]] && ok "G2: file-manager placed on target node $TARGET_NODE" || no "G2: file-manager on '$FMNODE', expected '$TARGET_NODE'"
fi

cyn "RESULT: PASS=$pass FAIL=$fail"
[[ "$fail" == 0 ]] && { grn "TENANT DR RESTORE: GREEN"; exit 0; } || { red "TENANT DR RESTORE: $fail failure(s)"; exit 1; }
