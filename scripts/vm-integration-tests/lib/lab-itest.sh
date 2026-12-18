#!/usr/bin/env bash
# scripts/vm-integration-tests/lib/lab-itest.sh — run one integration harness against a
# running lab cluster, from this machine, with the cluster's target settings:
#
#   lab.sh itest dev scripts/integration-notifications.sh [args…]
#
# The harness gets what an operator's profile would give it (see
# scripts/integration.env.example): the admin URL and login, the apex, SSH to the first
# server with KUBECTL set to scripts/lib/kubectl-remote.sh, and the lab CA as the CA
# bundle for curl and Python. INTEGRATION_ENV names an empty profile, so a stale
# scripts/integration.env or ~/.config/insula/integration.env can never retarget the
# run at another cluster.
#
# Uses the CL_* settings of lab_cluster_def.

# lab_itest <name> <script> [args…] — the harness's exit code.
lab_itest() {
  lab_cluster_def "$1" || return 1
  local script="${2:-}" vm host s1
  [[ -n "$script" && -f "$script" ]] || { echo "lab: itest needs a harness script (got '${script}')" >&2; return 2; }
  shift 2
  read -r vm host <<<"${CL_NODES[0]}"; s1="${CL_PREFIX}.${host}"
  [[ "$(VIRSH domstate "$vm" 2>/dev/null || true)" == running ]] \
    || { echo "lab: ${CL_NAME} is not running — lab.sh up ${CL_NAME} first" >&2; return 1; }

  local ca="$VMTEST_TMP_DIR/lab-ca.crt" profile="$VMTEST_TMP_DIR/itest.env"
  lab_ca_root >"$ca" || true
  [[ -s "$ca" ]] || { echo "lab: could not read the lab CA from ${LAB_SVC_VM}" >&2; return 1; }
  : >"$profile"
  echo "── ${script} against ${CL_NAME} (https://admin.${CL_APEX}, kubectl over SSH to ${s1}) ──" >&2
  (
    export ADMIN_HOST="https://admin.${CL_APEX}" API_URL="https://admin.${CL_APEX}" \
           API_BASE="https://admin.${CL_APEX}" PLATFORM_API_URL="https://admin.${CL_APEX}" \
           ADMIN_EMAIL="admin@${CL_APEX}" \
           PLATFORM_DOMAIN="$CL_APEX" PLATFORM_BASE_DOMAIN="$CL_APEX" MAIL_DOMAIN_APEX="$CL_APEX" \
           SSH_HOST="root@${s1}" SSH_KEY="$VMTEST_SSH_KEY" CONTROL_HOST="$s1" \
           KUBECTL="$REPO/scripts/lib/kubectl-remote.sh" \
           CURL_CA_BUNDLE="$ca" SSL_CERT_FILE="$ca" REQUESTS_CA_BUNDLE="$ca" NODE_EXTRA_CA_CERTS="$ca" \
           INTEGRATION_ENV="$profile"
    ADMIN_PASSWORD="$(lab_state_secret "LAB_${CL_NAME^^}_ADMIN_PASSWORD" 24)"
    export ADMIN_PASSWORD
    bash "$script" "$@"
  )
}
