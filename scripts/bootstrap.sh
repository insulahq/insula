#!/usr/bin/env bash
set -euo pipefail

# bootstrap.sh — One-command server setup for the k8s hosting platform.
# Run directly on a fresh Debian 12/13 or Ubuntu 22.04+ server,
# or remotely from your workstation via --remote.

# ─── Remote execution mode ──────────────────────────────────────────────────
REMOTE_HOST=""
SSH_KEY=""
SSH_USER="root"

# Parse --remote, --ssh-key, --ssh-user from args before main arg parsing
REMAINING_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --remote)   REMOTE_HOST="$2"; shift 2 ;;
    --ssh-key)  SSH_KEY="$2"; shift 2 ;;
    --ssh-user) SSH_USER="$2"; shift 2 ;;
    *)          REMAINING_ARGS+=("$1"); shift ;;
  esac
done
set -- "${REMAINING_ARGS[@]}"

if [[ -n "$REMOTE_HOST" ]]; then
  echo "════════════════════════════════════════════════"
  echo "  Remote Bootstrap — $REMOTE_HOST"
  echo "════════════════════════════════════════════════"
  # Build SSH options as an array so spaces or special chars in the
  # --ssh-key path don't split into separate words. Unquoted expansion
  # of a single string would break on `id_rsa with spaces`.
  #
  # ServerAliveInterval keeps the tail-SSH alive during long quiet
  # phases (e.g. waiting on slow Stalwart rollout). Phase-1 design
  # bootstrap silently waits ~5 min for a
  # Deployment rollout; without keepalives, the SSH session times
  # out, the remote shell gets SIGHUP, bootstrap.sh dies mid-run.
  SSH_OPTS=(
    -o StrictHostKeyChecking=accept-new
    -o ConnectTimeout=10
    -o ServerAliveInterval=30
    -o ServerAliveCountMax=120
  )
  [[ -n "$SSH_KEY" ]] && SSH_OPTS+=(-i "$SSH_KEY")

  REMOTE_LOG="/var/log/hosting-platform-bootstrap.log"
  REMOTE_RUNDIR="/run/hosting-platform-bootstrap"

  echo "Copying bootstrap script to $REMOTE_HOST..."
  scp "${SSH_OPTS[@]}" "$0" "${SSH_USER}@${REMOTE_HOST}:/tmp/bootstrap.sh"

  # Clean stale staging dirs from a PRIOR --remote bootstrap of this node.
  # `scp -r lib host:/tmp/lib` NESTS into /tmp/lib/lib/ when /tmp/lib already
  # exists, so the remote bootstrap then fails with "phase library missing at
  # /tmp/lib/bootstrap-phases.sh". Removing them first guarantees scp recreates
  # them at the expected paths.(Observed on a clean re-bootstrap.)
  ssh "${SSH_OPTS[@]}" "${SSH_USER}@${REMOTE_HOST}" 'rm -rf /tmp/lib /tmp/platform /tmp/k8s' || true

  # Also copy the lib/ sibling dir so resources the script reads at
  # runtime (e.g. lib/secrets-denylist.jq used by the Tier-1 bundle
  # generator) resolve as `${dirname $0}/lib/...` on the remote. Without
  # this, fresh-bootstrap on a re-imaged box logs:
  #   "WARN: secrets-denylist.jq not found at /tmp/lib/secrets-denylist.jq"
  # and silently skips bundle creation — meaning the operator has no
  # rescue artifact if the cluster gets bricked before they enable
  # backups. Caught on testing.example.test.
  local_script_dir="$(cd "$(dirname "$0")" && pwd)"
  if [[ -d "${local_script_dir}/lib" ]]; then
    echo "Copying scripts/lib/ to $REMOTE_HOST..."
    scp -r "${SSH_OPTS[@]}" "${local_script_dir}/lib" "${SSH_USER}@${REMOTE_HOST}:/tmp/lib"
  fi
  # Also carry platform/ (VERSION + cosign.pub) so the end-of-run platform-ops
  # install phase can resolve its target version + trust anchor on the remote.
  # The remote script lives flattened at /tmp/bootstrap.sh, so phase_platform_ops
  # resolves the repo root as the dir BESIDE the script (/tmp/platform/VERSION).
  if [[ -d "${local_script_dir}/../platform" ]]; then
    echo "Copying platform/ to $REMOTE_HOST..."
    scp -r "${SSH_OPTS[@]}" "${local_script_dir}/../platform" "${SSH_USER}@${REMOTE_HOST}:/tmp/platform"
  fi
  # And the ModSecurity plugin source: install_traefik turns it into a
  # ConfigMap before Traefik starts, long before the k8s/ tree is cloned.
  if [[ -d "${local_script_dir}/../k8s/base/traefik/plugins/modsecurity" ]]; then
    echo "Copying the ModSecurity plugin source to $REMOTE_HOST..."
    ssh "${SSH_OPTS[@]}" "${SSH_USER}@${REMOTE_HOST}" 'mkdir -p /tmp/k8s/base/traefik/plugins'
    scp -r "${SSH_OPTS[@]}" "${local_script_dir}/../k8s/base/traefik/plugins/modsecurity" \
      "${SSH_USER}@${REMOTE_HOST}:/tmp/k8s/base/traefik/plugins/modsecurity"
  fi

  # Pass the original args via a base64-encoded blob so spaces, quotes,
  # and shell metacharacters survive the SSH round-trip intact without
  # any quoting boundary games. The remote decoder re-tokenises via
  # bash's printf+read, preserving every arg as a separate word.
  #
  # Why not printf '%q' + interpolation: the resulting tokens land
  # inside a nested bash -c context and any `'` in a value (e.g.
  # `--label='foo bar'`) breaks the outer single-quote boundary.
  # Base64 sidesteps that entirely — only an alphanumeric blob crosses
  # the shell quoting boundary.
  remote_args_b64=$(printf '%s\0' "$@" | base64 | tr -d '\n')

  # Credential env vars must ALSO cross, or the flags that depend on them are
  # dead on this path. --backup-target-s3-* deliberately refuses to take the
  # access/secret key as flags (they would land in `ps`/cmdline), reading them
  # from the environment instead — but ssh forwards no environment by default
  # and the block below forwards ARGS only, so the remote bootstrap never saw
  # them and every --remote install silently logged
  #   "env vars ... are not both set — skipping"
  # and came up with no backup target at all.
  #
  # These go over the SSH channel's STDIN, not in the command string: the
  # command string becomes the remote shell's argv and would be readable in the
  # remote `ps` for the life of the launch. The remote decodes them into
  # exported vars (never a file, never the log), which the nohup'd bootstrap
  # then inherits — the same exposure as exporting them for a local run, which
  # is the documented usage.
  remote_env_b64=""
  if [[ -n "${BACKUP_TARGET_S3_ACCESS_KEY:-}" || -n "${BACKUP_TARGET_S3_SECRET_KEY:-}" ]]; then
    remote_env_b64=$(printf '%s\0' \
      "BACKUP_TARGET_S3_ACCESS_KEY=${BACKUP_TARGET_S3_ACCESS_KEY:-}" \
      "BACKUP_TARGET_S3_SECRET_KEY=${BACKUP_TARGET_S3_SECRET_KEY:-}" \
      | base64 | tr -d '\n')
    echo "Forwarding backup-target credentials to $REMOTE_HOST (via stdin, not argv)..."
  fi

  echo "Launching bootstrap on $REMOTE_HOST (detached + tail)..."
  # Phase 1: launch bootstrap detached on remote. nohup + redirect
  # stdin/out/err so the process is fully detached from the launch
  # SSH session — closing the launch SSH does NOT propagate
  # SIGHUP/SIGTERM. `disown` removes it from this shell's job table
  # so the SSH connection can close cleanly.
  #
  # PID capture: we run the bootstrap directly under `nohup bash -c`
  # so `$!` is the launcher-bash PID (the parent of bootstrap.sh).
  # Using `setsid` here would fork a new session leader and exit
  # immediately, making $! refer to a defunct PID — Phase 2's
  # `kill -0` would always fail(caught in code review).
  ssh "${SSH_OPTS[@]}" "${SSH_USER}@${REMOTE_HOST}" "
    set -euo pipefail
    mkdir -p ${REMOTE_RUNDIR}
    rm -f ${REMOTE_RUNDIR}/exit
    chmod +x /tmp/bootstrap.sh
    # Truncate prior log so we tail only this run.
    : > ${REMOTE_LOG}
    # Decode args once at launch; the array survives until bootstrap
    # exits. mapfile -d '' reads NUL-delimited base64-decoded stream.
    mapfile -d '' BOOTSTRAP_ARGS < <(printf '%s' '${remote_args_b64}' | base64 -d)
    # Credential env blob arrives on STDIN (see the sender above). Exported
    # here in the launching shell so the nohup'd bootstrap INHERITS them —
    # \`export \"KEY=value\"\` assigns without evaluating the value, so a secret
    # containing quotes or \$(...) cannot execute. Nothing is written to disk
    # and nothing reaches \${REMOTE_LOG}.
    IFS= read -r REMOTE_ENV_B64 || true
    if [ -n \"\${REMOTE_ENV_B64:-}\" ]; then
      mapfile -d '' BOOTSTRAP_ENV < <(printf '%s' \"\$REMOTE_ENV_B64\" | base64 -d)
      for _pair in \"\${BOOTSTRAP_ENV[@]}\"; do
        [ -n \"\$_pair\" ] && export \"\$_pair\"
      done
      unset REMOTE_ENV_B64 BOOTSTRAP_ENV _pair
    fi
    # Run bootstrap.sh as a child of bash -c so we can capture its
    # exit code (note: NOT exec, which would replace the bash and
    # never run the echo). \"\$@\" inside bash -c expands to the
    # positional params we pass after the script-name slot.
    nohup bash -c '/tmp/bootstrap.sh \"\$@\"; rc=\$?; echo \$rc > ${REMOTE_RUNDIR}/exit; exit \$rc' \
      bootstrap-remote \"\${BOOTSTRAP_ARGS[@]}\" </dev/null >>${REMOTE_LOG} 2>&1 &
    PID=\$!
    disown || true
    echo \$PID > ${REMOTE_RUNDIR}/pid
    echo \"remote bootstrap pid=\$PID\"
  " <<<"$remote_env_b64" || { echo "ERROR: remote launch failed" >&2; exit 1; }

  # Phase 2: stream-tail the log until the bootstrap process exits.
  #
  # The first thing bootstrap.sh does is harden SSH (Phase 1), which
  # restarts sshd and resets any in-progress SSH session. Our tail-SSH
  # will hit this window and get "Connection reset by peer" on KEX.
  # sshd can also bounce later for other reasons (config reload,
  # network blips). The bootstrap process itself keeps running
  # detached on the remote regardless — we just need to reconnect.
  #
  # Outer reconnect loop: each iteration opens a fresh SSH that
  # follows the log from a byte offset (tracked locally) and exits
  # once the remote writes /run/.../exit. If the SSH dies before
  # then, we reconnect with backoff. Max ~10 min of reconnect
  # attempts (60 attempts × 10s) — enough for any plausible sshd
  # restart, well short of a real failure.
  echo "Streaming ${REMOTE_LOG} (Ctrl-C aborts tail only; bootstrap keeps running on remote)..."
  local_byte_offset=0
  attempt=0
  max_attempts=60
  while [[ $attempt -lt $max_attempts ]]; do
    attempt=$((attempt+1))

    # Fast-path: check if bootstrap has already finished. Uses a
    # short connect-timeout so a refusing sshd doesn't block long.
    rc_line=$(ssh "${SSH_OPTS[@]}" -o ConnectTimeout=5 -o BatchMode=yes \
      "${SSH_USER}@${REMOTE_HOST}" "cat ${REMOTE_RUNDIR}/exit 2>/dev/null" 2>/dev/null || true)
    if [[ -n "$rc_line" ]]; then
      # Bootstrap done — dump any unprinted tail and exit with rc.
      ssh "${SSH_OPTS[@]}" "${SSH_USER}@${REMOTE_HOST}" \
        "tail -c +$((local_byte_offset+1)) ${REMOTE_LOG} 2>/dev/null || true" 2>/dev/null || true
      echo ""
      echo "remote bootstrap exited rc=${rc_line}"
      exit "$rc_line"
    fi

    # Tail loop. The SSH command tails-from-offset, polls for the
    # exit marker, and reports back via its own exit code:
    #   0 = bootstrap finished cleanly (exit marker appeared)
    #   1 = bootstrap PID disappeared without writing rc (real bug)
    # Any other code (255, etc.) = SSH transport failure — reconnect.
    #
    # On the remote side, `tail -c +N` resumes from a byte offset
    # (1-indexed) so reconnects don't re-print already-shown lines.
    # We capture how many bytes the remote shipped this iteration
    # and bump local_byte_offset to match.
    bytes_file=$(mktemp)
    set +e
    ssh "${SSH_OPTS[@]}" "${SSH_USER}@${REMOTE_HOST}" "
      tail -c +$((local_byte_offset+1)) -F ${REMOTE_LOG} 2>/dev/null &
      TAIL=\$!
      while [ ! -f ${REMOTE_RUNDIR}/exit ]; do
        if ! kill -0 \"\$(cat ${REMOTE_RUNDIR}/pid 2>/dev/null)\" 2>/dev/null; then
          sleep 3
          if [ ! -f ${REMOTE_RUNDIR}/exit ]; then
            kill \$TAIL 2>/dev/null || true
            wait \$TAIL 2>/dev/null || true
            exit 1
          fi
        fi
        sleep 2
      done
      sleep 1
      kill \$TAIL 2>/dev/null || true
      wait \$TAIL 2>/dev/null || true
    " | tee >(wc -c >"$bytes_file")
    # PIPESTATUS[0] is ssh's rc; $? would be tee's (always 0).
    ssh_rc=${PIPESTATUS[0]}
    set -e
    bytes_this_iter=$(cat "$bytes_file" 2>/dev/null | tr -d ' ')
    rm -f "$bytes_file"
    [[ -n "$bytes_this_iter" ]] && local_byte_offset=$((local_byte_offset + bytes_this_iter))

    case $ssh_rc in
      0)
        # Bootstrap exit marker appeared mid-tail; fetch + exit.
        rc_line=$(ssh "${SSH_OPTS[@]}" "${SSH_USER}@${REMOTE_HOST}" \
          "cat ${REMOTE_RUNDIR}/exit" 2>/dev/null || echo "1")
        echo ""
        echo "remote bootstrap exited rc=${rc_line}"
        exit "$rc_line"
        ;;
      1)
        echo "" >&2
        echo "ERROR: remote bootstrap process disappeared without writing exit code" >&2
        echo "  inspect ${REMOTE_LOG} on ${REMOTE_HOST}" >&2
        exit 130
        ;;
      *)
        # SSH transport error (255, network reset, etc.). Wait
        # briefly for sshd to settle and reconnect. The bootstrap
        # process on the remote is unaffected.
        echo "" >&2
        echo "  [tail-SSH attempt ${attempt}/${max_attempts} dropped (rc=${ssh_rc}) — reconnecting in 10s; bootstrap continues on remote]" >&2
        sleep 10
        ;;
    esac
  done

  echo "ERROR: exceeded ${max_attempts} tail-reconnect attempts — bootstrap may still be running on remote" >&2
  echo "  inspect ${REMOTE_LOG} on ${REMOTE_HOST} manually" >&2
  exit 131
fi

# ─── Configuration ────────────────────────────────────────────────────────────

NODE_ROLE=""
# M1: host-tenant-workloads. Controls whether this node accepts tenant
# pods in addition to system ones. "" means "derive from role"
# (server→false, worker→true) so existing single-node installs keep
# working unchanged. Set explicitly via --host-tenant-workloads.
HOST_CLIENT_WORKLOADS=""
PLATFORM_ENV="production"
PLATFORM_DOMAIN=""
# Fixed sentinel Domain that holds the Stalwart webmail master principal
# (`master@local.host`). DECOUPLED from PLATFORM_DOMAIN/mail.<apex> on
# purpose: the master is used only for IMAP/JMAP master-auth
# impersonation, never for mail routing or DNS/MX, so pinning it to a fixed
# Domain means a mail-domain rename never strands it. `.host` is a real
# gTLD — verified Stalwart 0.16 accepts it for auth (it rejects only the
# reserved `.local` pseudo-TLD, the reason the master moved off
# master.local). Reserved platform-side (backend reserved-subdomains.ts) so
# no tenant can claim it. Keep in sync with MASTER_SENTINEL_DOMAIN in
# backend/src/modules/mail-admin/stalwart-master-user.ts.
STALWART_MASTER_DOMAIN="local.host"
K3S_SERVER_IP=""
K3S_TOKEN=""
# The cluster's peers as the join target reports them (verify_join_credentials):
# every etcd member for a server join, every API server for a worker join.
# seed_firewall_sets admits them on THIS node before k3s starts — the etcd leader
# replicates to a joining server's :2380 from wherever it runs, not only from the
# --server node.
JOIN_PEERS_V4=()
JOIN_PEERS_V6=()
# When this run started installing k3s for a join: k3s_journal_errors shows only
# that attempt's lines, not an earlier one's.
JOIN_STARTED_AT=""
# --node-name, and the name resolve_k8s_node_name settles on. Every step uses
# K8S_NODE_NAME, never $(hostname) — see "Node identity" below.
NODE_NAME_FLAG=""
K8S_NODE_NAME=""
# What this run does, decided ONLY by flags (resolve_bootstrap_mode):
#   create — no --join-as: this host becomes the FIRST server of a NEW cluster
#            and installs the platform.
#   join   — --join-as server|worker + --server + --token: this host joins an
#            EXISTING cluster and does node-local work only. It never touches
#            cluster-wide state (config, manifests, secrets, databases, helm).
# The old shape — `--join-as server` both creating a cluster (no --server) and
# joining one (with --server) — let a second server re-run the whole install
# against a live production cluster: the cluster config was rewritten with the
# joiner's defaults (Let's Encrypt STAGING issuer, its own IP as the mail IP),
# every seed-once object was force-applied back to its manifest default, and a
# second super_admin was seeded.
BOOTSTRAP_MODE=""
# Every --flag the operator passed, in order. The join allowlist reads it.
PASSED_FLAGS=()
# true only when install_k3s installed k3s on this host in THIS run. A fresh
# node already reflects every host-migration of this release, so its ledger is
# stamped as a baseline instead of replaying them (see stamp_host_migration_baseline).
K3S_FRESH_INSTALL=false
# Latest 1.36 patch, deliberately not the newer 1.37 minor: a k3s minor changes the
# Kubernetes API surface and needs its own Longhorn / Calico / CNPG /
# system-upgrade-controller compatibility check. Existing clusters take this pin
# through the upgrade run's opt-in Kubernetes step (ADR-064 §8), not a host-migration.
K3S_VERSION="v1.36.8+k3s1"
CALICO_VERSION="v3.33.1"

# Pod CIDR — passed to k3s as --cluster-cidr and used in the firewall
# allow-list so pods can reach the host's control-plane ports via
# kube-proxy Service-VIP DNAT (which preserves the pod source IP).
# Without this, fresh installs race: pods crashloop with "i/o timeout"
# against 10.43.0.1:443 until Calico's natOutgoing POSTROUTING chain
# is fully active and starts SNAT'ing pod traffic. Existing clusters
# work because Calico SNAT settled before any pod tried; observed on
# fresh testing host. Keep in sync with install_k3s_server's
# cluster_cidr_arg.
POD_CIDR_V4="10.42.0.0/16"

# ─── IPv6 dual-stack (R13) — OPT-IN via --dual-stack ────────────────────────
#
# Default stays IPv4-only: every existing install path is untouched, and a
# cluster only becomes dual-stack when the operator asks for it. This matters
# because k3s CANNOT change --cluster-cidr after install — flipping the default
# would silently make re-bootstrapping an existing host a destructive operation.
#
# Pod/service v6 ranges are ULA + natOutgoing, mirroring the IPv4 model exactly:
# pods get fd42:… addresses and the node's GLOBAL v6 is what the internet talks
# to, with CNI portmap DNAT'ing hostPort 80/443/25/… down to the pod the same way
# it does for IPv4. That is sufficient for the actual requirement — IPv6-only
# clients reaching panels/API/tenant routes/mail — and avoids depending on the
# provider routing a delegated prefix to the node. Giving pods globally-routable
# addresses (true end-to-end v6, no NAT) is a later, separate step.
#
# Service v6 must be /108 or larger (Kubernetes caps the service CIDR size);
# /112 leaves 65k service IPs, far past what a node ever allocates.
# Tri-state, resolved in preflight by resolve_dual_stack():
#   auto  (default) — enable IFF this node has a global IPv6 AND that address is
#                     provably routable (probe_ipv6_egress). "Bound" is not
#                     enough: a SLAAC/RA address whose prefix the provider never
#                     routed looks identical to a working one in `ip -6 addr`.
#   true            — forced on by --dual-stack (errors when no v6 exists)
#   false           — forced off by --no-dual-stack
#
# Why auto is gated on a REACHABILITY probe rather than mere detection: the two
# mistakes are not symmetric. Forgetting the flag costs one flag on the next
# install. Enabling it on an unroutable address publishes an AAAA that nothing
# answers on — it reaches --node-external-ip, then the ingress-external-ips
# reconciler copies it onto the Traefik Service, then tenant apex records — so
# v6-only clients fail outright and every dual-stack client eats a connect
# timeout first. And k3s fixes cluster-cidr/service-cidr at install, so undoing
# it means re-bootstrapping the cluster. Same principle the mail AAAA path
# already encodes: a wrong AAAA is worse than no AAAA.
DUAL_STACK=auto
# Set by --yes/--assume-yes. Suppresses the interactive holds below.
ASSUME_YES=false
# Reachability targets for the `auto` decision. Two independent anycast
# operators, so one blocked destination isn't read as broken IPv6.
#
# IP LITERALS, not hostnames, and deliberately so: the question is "does IPv6
# ROUTE", and a hostname probe also requires working AAAA resolution, which
# conflates two failures. (It also bites in practice — the first cut of this used
# `ipv6.cloudflare.com`, which does not resolve at all, so the "second" target
# was dead weight and only the first was ever really testing anything.)
#
# TCP/443 rather than ICMP because ICMPv6 egress is filtered on plenty of
# providers while HTTPS works. Certificate validation is skipped (-k at the call
# site): connecting by IP can't match a cert, and a completed TCP+TLS handshake
# already proves the packets round-trip, which is all we are asking.
IPV6_PROBE_TARGETS=("[2606:4700:4700::1111]" "[2001:4860:4860::8888]")
IPV6_PROBE_TIMEOUT=6
POD_CIDR_V6="fd42:42::/56"
SERVICE_CIDR_V6="fd42:43::/112"
SERVICE_CIDR_V4="10.43.0.0/16"

# The exact --cluster-cidr / --service-cidr strings handed to k3s, comma-joined
# on dual-stack ("10.42.0.0/16,fd42:42::/56"). Two consumers, in DIFFERENT
# top-level functions:
#   1. install_k3s_server()      — the k3s install flags themselves
#   2. apply_platform_manifests() — the `platform-cluster-cidrs` ConfigMap that
#      the backend reads to build tenant NetworkPolicies and trusted-proxy rows
# They used to be `local` to (1), so (2) read an UNSET name and its `if [[ -n
# … ]]` guard never fired — the ConfigMap was never created on ANY cluster.
# On IPv4-only that was invisible (the backend's built-in defaults are the same
# 10.42/10.43), but on dual-stack it silently cost tenants ALL IPv6 egress:
# with no v6 CIDRs to except, buildTenantNetworkPolicies() emits no `::/0` rule
# at all, and an egress policy with no v6 rule denies v6 outright. Proven on VM
# run 6e9e214b — a tenant pod could reach the node over IPv4 but not IPv6, so a
# tenant app resolving mail.<apex> to its AAAA could not send mail.
cluster_cidr_args() { # -> "<pod-cidrs> <svc-cidrs>"
  local pod="$POD_CIDR_V4" svc="$SERVICE_CIDR_V4"
  if [[ "$DUAL_STACK" == true ]]; then
    pod="${pod},${POD_CIDR_V6}"
    svc="${svc},${SERVICE_CIDR_V6}"
  fi
  printf '%s %s' "$pod" "$svc"
}

# SSH-via-mesh — opt-in firewall scoping for SSH (:22).
#
# Default behaviour is unchanged: `tcp dport 22 accept` is public,
# matching the historical bootstrap.sh that assumed operators gate SSH
# externally (cloud-firewall, workstation IP via --allow-source).
#
# When SSH_VIA_MESH_IFACE is non-empty (set via --ssh-via-mesh <iface>),
# the public :22 accept is REPLACED with a scoped rule:
#   iif "<iface>"                          tcp dport 22 accept
#   ip  saddr @trusted_ranges_v4           tcp dport 22 accept
#   ip6 saddr @trusted_ranges_v6           tcp dport 22 accept
# So operators with the workstation IP in --allow-source still get in
# via the trusted_ranges path even when the mesh agent is down.
#
# Surfaces via /etc/hosting-platform/firewall/firewall.conf for the
# security-probe DaemonSet to read.
SSH_VIA_MESH_IFACE=""

# Always-on set-mode firewall. cluster_peers_v{4,6} nft sets gate
# cluster-internal control-plane ports (6443/8443/10250/5473/2379-2380),
# converged from kube-API node InternalIPs by the peer-firewall-
# reconciler DaemonSet. trusted_ranges_v{4,6} nft sets gate full TCP/UDP
# from operator-blessed ranges (workstation IPs, hosting-provider
# private LANs, monitoring scrapers, NetBird/Tailscale CIDRs). The
# admin panel writes ClusterTrustedRange CRDs; bootstrap-time entries
# are seeded from the repeatable --allow-source flag below.
ALLOW_SOURCE_LIST_V4=()
ALLOW_SOURCE_LIST_V6=()
# Repeatable --pre-enroll-peer <IP> seeds cluster_peers_v{4,6} on the
# first-server bootstrap so subsequent --join-as server/worker invocations
# from those IPs can hit :6443 immediately. Without pre-enrollment, the
# joining node's k3s.service first-start fails (peer firewall closed), and
# the operator must SSH to the first server and run
# /usr/local/bin/peer-firewall-add <IP> manually before the join can
# proceed. Pass once per joining-node-IP (or comma-separated):
#   ./bootstrap.sh --join-as server --domain ... \
#                  --pre-enroll-peer 10.1.0.4 \
#                  --pre-enroll-peer 10.1.0.2
PRE_ENROLL_PEERS_V4=()
PRE_ENROLL_PEERS_V6=()
# Two DISTINCT roles, deliberately split:
#   CLUSTER_NETWORK_CIDR{,_V6} - FIREWALL mesh-whitelist only (mirrored
#     into ALLOW_SOURCE_LIST_V*). Auto-detected from wt0/tailscale0 when
#     unset; safe - it only widens the trust set, never changes how k3s
#     binds/advertises.
#   NODEIP_PIN_CIDR{,_V6}      - k3s --node-ip/--advertise-address PIN.
#     Set ONLY by an explicit --cluster-network-cidr flag. When set, k3s
#     binds+advertises the host IP inside this CIDR (e.g. the NetBird
#     wt0 IP) instead of the public IP, and joins use that private IP.
# Previously a single var drove both, and the firewall mesh auto-detect
# SILENTLY also flipped on node-ip pinning - so merely having NetBird up
# at bootstrap pinned the control plane to the mesh with no flag passed
# (broke staging: node InternalIPs became mesh 100.120.x
# while DNS had public IPs -> mail/cert integration failures). Default
# is now SET mode with a PUBLIC node-ip; mesh is firewall-whitelisted
# but node-ip pinning requires the explicit flag.
CLUSTER_NETWORK_CIDR=""
CLUSTER_NETWORK_CIDR_V6=""
NODEIP_PIN_CIDR=""
NODEIP_PIN_CIDR_V6=""
# Calico-managed WireGuard (UDP/51821): public by default. Public-key
# auth makes the surface effectively zero. Operators on a real private
# VLAN may opt-in to scope it to trusted_ranges via
# --calico-wg-public=false. Not recommended on NetBird/Tailscale meshes:
# Calico's WG endpoint is announced as the underlay (eth0) IP, not the
# mesh IP, so scoping would block legitimate handshakes.
CALICO_WG_PUBLIC="true"
# Calico pod-network MTU. Empty = auto-detect at install time:
# pick the underlay interface (mesh first via wt0/tailscale0/wg0,
# else default-route iface) and subtract 110 bytes for Calico's
# overhead (WireGuard 60 + VXLAN 50). Operators with mixed
# underlays should pin --calico-mtu to the smallest expected
# underlay − 110 to avoid frag-on-the-mesh-side pain.
# Examples:
#   public-only Ethernet:           1500 − 110 = 1390 (we'll round to 1380 for headroom)
#   on a NetBird mesh (wt0=1420):   1420 − 110 = 1310
#   on Tailscale (tailscale0=1280): 1280 − 110 = 1170
# Floor: 1280 (IPv6 minimum). Ceiling: 8990 (jumbo-frame headroom).
CALICO_MTU=""
# DRY_RUN: when true, bootstrap exits cleanly after Phase 1 package
# install. Used by scripts/test-bootstrap-os-matrix.sh to validate the
# OS-family detection + package availability across distros in
# disposable Docker containers (no systemd, no nftables apply, no
# k3s install). NOT for production use.
DRY_RUN=false

# ─── Pinned component versions ────────────────────────────────────────────────
# Updated. When bumping, verify:
#   1. Longhorn compatibility matrix covers the chosen k3s/k8s version
#   2. All Helm chart versions are published at their respective repos
#   3. Run `kubectl kustomize` on all overlays + redeploy staging before prod
# Latest-stable checks done against GitHub releases for each project.
LONGHORN_VERSION="v1.13.1"               # existing clusters: host-migration 2026.12.11/0005. V1 engine only (no V2/SPDK). 1.13 adds the longhorn-global-manager Deployment and internal NetworkPolicies — see install_longhorn
# Flux CLI + controllers (flux install deploys controller versions
# matching the CLI). Pinned — the GitOps engine was the
# LAST unpinned core component: every bootstrap silently took whatever
# fluxcd.io/install.sh shipped that day, so two nodes bootstrapped a
# week apart could run different reconciler behaviour (R15 lesson —
# unpinned drift is how the ssa-policy surprise class happens).
# Existing clusters: host-migration 2026.12.9/0003.
FLUX_VERSION="2.10.2"
# Existing clusters: host-migration 2026.12.11/0002.
TRAEFIK_CHART_VERSION="43.3.1"          # app v3.8.2; verify: helm search repo traefik/traefik

# ─── Remote installer script integrity ──────────
# k3s, Helm and Flux are installed by piping an upstream shell script into a
# root shell. Before this, all three were fetched unpinned and unverified —
# and the Helm one came from the `main` BRANCH, a mutable ref. A compromise of
# any of those endpoints (or of helm's default branch) was root RCE on every
# node this script ever provisions. That is out of step with the rest of the
# platform, which cosign-verifies its own `insula` binary before running it.
#
# We keep executing the upstream installers (rewriting the k3s install flow
# would be a far larger risk) but verify each script against a digest pinned
# HERE before it runs. Tampering now fails closed.
#
# TO REFRESH A PIN (upstream published a new installer):
#   curl -fsSL <url> | sha256sum
# Review the diff of the script first — this pin is the trust anchor:
#   curl -fsSL <url> -o /tmp/new.sh && diff <(curl -fsSL <url>) /tmp/old.sh
# These are digests of the INSTALLER SCRIPTS, not of the released binaries;
# each installer separately verifies the binary it downloads against the
# checksum published with that release.
#
# NOT an infra version pin: nothing here changes which k3s/helm/flux VERSION
# gets installed, so ci-migration-coverage.sh does not require a matching
# host-migration (existing nodes already have these tools installed).
# ★ The k3s installer is fetched from the VERSION-PINNED TAG, not get.k3s.io.
#
# Settled by operator decision (ROADMAP R26): this moves the install path's
# download host from k3s.io to raw.githubusercontent.com, which bootstrap
# ALREADY required for Calico, Helm and the CSI snapshotter — so it adds no
# third party and removes one, since k3s.io is now contacted nowhere in this
# script. Egress allowlists can drop k3s.io.
#
# get.k3s.io serves master's install.sh, so this pin broke EVERY fresh
# install the moment upstream edited that file for any reason — which they
# did, and it did: a clean bootstrap died at
# "k3s installer checksum MISMATCH — refusing to execute" on a file nobody
# here had touched. The guard was right and the target was wrong.
#
# Fetching the installer that shipped WITH the k3s release we pin is both
# more correct and stable: the digest now changes only when K3S_VERSION
# does, which is a change someone here makes deliberately and which already
# requires a host-migration. (ROADMAP R26.)
#
# TO REFRESH: bump K3S_VERSION, then
#   curl -fsSL https://raw.githubusercontent.com/k3s-io/k3s/<VERSION>/install.sh | sha256sum
# and diff it against the previous tag's before trusting it.
#
# Provenance of this value, verified rather than assumed: it is
# raw.githubusercontent.com/k3s-io/k3s at tag v1.36.8+k3s1 (byte-identical to the
# v1.36.7+k3s1, v1.36.6+k3s1, v1.36.5+k3s1 and v1.36.2+k3s1 installers it replaced — same digest). Against the
# master installer it was previously pinned to, the only differences are
# SUSE/SLE-Micro RPM repo selection, CoreOS/Flatcar detection, and the
# generated uninstall script's k3s-selinux removal — none of which touches
# any OS in the support matrix (Debian/Ubuntu, RHEL family).
K3S_INSTALLER_PINNED_VERSION="v1.36.8+k3s1"
K3S_INSTALLER_SHA256="46177d4c99440b4c0311b67233823a8e8a2fc09693f6c89af1a7161e152fbfad"

# Resolved at FETCH time, not here: `--k3s-version` is parsed long after this
# line, so an eager URL would install one version while verifying another
# version's installer — the kind of mismatch a pin exists to prevent.
k3s_installer_url() {
  printf 'https://raw.githubusercontent.com/k3s-io/k3s/%s/install.sh' "$K3S_VERSION"
}

# ★ A pinned digest only describes the version it was taken from.
#
# `--k3s-version` now changes the URL too, so the pin above stops applying.
# Refusing is the only safe answer: silently verifying v1.36.2's installer
# while installing something else is worse than not verifying at all,
# because it looks verified. `--k3s-installer-sha256` is how an operator
# says they have reviewed the other one.
assert_k3s_installer_pin() {
  [[ "$K3S_VERSION" == "$K3S_INSTALLER_PINNED_VERSION" ]] && return 0
  [[ -n "${K3S_INSTALLER_SHA256_OVERRIDE:-}" ]] && { K3S_INSTALLER_SHA256="$K3S_INSTALLER_SHA256_OVERRIDE"; return 0; }
  error "--k3s-version ${K3S_VERSION} needs its own installer digest: the pin here is for ${K3S_INSTALLER_PINNED_VERSION}. Review
  https://raw.githubusercontent.com/k3s-io/k3s/${K3S_VERSION}/install.sh
then pass --k3s-installer-sha256 <sha256 of that file>."
}
HELM_INSTALLER_SHA256="e4a604efcff328eef2b2c7e67445d609f333e3875b34420ebf4e5ae379d259bb"
# Flux's installer as it is at the FLUX_VERSION tag (install_flux reads it from
# raw.githubusercontent.com/fluxcd/flux2/v${FLUX_VERSION}/install/flux.sh). The
# old source, fluxcd.io/install.sh, follows flux2's main branch: a one-word
# comment fix there changed its digest and every fresh install stopped at
# install_flux. A tag does not move, so this pin changes only with FLUX_VERSION.
FLUX_INSTALLER_SHA256="60b78fb0ff7ff63f43e5d97a7bf020380e97c9da73d11aa5f44246ea0e5c9053"

# Helm's installer is pinned to a TAG, not `main` — `main` is a moving target
# and re-pointing it silently changes what runs as root on every fresh node.
# Stays on the Helm 3 installer deliberately: Helm 4 is out (v4.2.3) but is a
# major-version move for every chart install in this script and belongs in its
# own change, not a security fix. Note this pins the INSTALLER, not the helm
# binary version the installer resolves (still latest 3.x).
HELM_INSTALLER_REF="v3.20.0"

# Download a remote installer script, verify it against a pinned sha256, and
# echo the VERIFIED SCRIPT CONTENT on stdout. Caller pipes it into a shell.
# Aborts the whole bootstrap on any mismatch (fail closed).
#
# Content, not a temp file, on purpose:
#   - nothing is written to /tmp, so there is no cleanup to get wrong (an
#     earlier draft used a temp file plus an EXIT trap; the trap never fired
#     because the function is always called in a command-substitution SUBSHELL,
#     and it would also have clobbered the RETURN/EXIT traps the bundle helpers
#     further down this script install);
#   - the bytes that are verified are the exact bytes that get executed — no
#     window between check and use.
# STDOUT OF THIS FUNCTION IS A PAYLOAD — it is piped straight into `sh`.
#
# So it must NEVER emit diagnostics on stdout, and it deliberately does not use
# error()/ui_fail() for its failure paths. In rich mode every ui_* emitter prints
# to STDOUT by design (the renderer draws there), so a failure routed through
# error() was captured by the caller's `$(...)` and piped into `sh`, which then
# tried to EXECUTE the human-readable message:
#
#     : not found
#     sh: 2: url:: not found
#     sh: 3: expected:: not found
#     sh: 8: Syntax error: "(" unexpected
#
# Worse, `exit 1` inside a command substitution only exits the SUBSHELL, so the
# guard that says "refusing to execute" neither refused nor aborted — bootstrap
# carried on past a failed integrity check. (The tampered body itself was never
# executed, since the mismatch path never reaches the final printf; but the
# install continued into an undefined state instead of stopping.)
#
# Both halves are fixed: diagnostics go to stderr here, and every call site
# captures + checks before piping (see install_k3s_* / install_flux).
_fvs_fail() { printf '%s\n' "$*" >&2; exit 1; }

fetch_verified_script() {
  local url="$1" expected="$2" label="$3"
  local body actual
  # The `&& printf x` sentinel preserves TRAILING NEWLINES: command
  # substitution strips them, which would make the digest computed here
  # differ from the one an operator gets by running the documented
  # `curl -fsSL <url> | sha256sum`. (Caught in testing — every pin
  # mismatched by exactly the stripped newline.) The `&&` also means a
  # curl failure short-circuits the printf, so the substitution's exit
  # status is still curl's.
  if ! body="$(curl --retry 3 --retry-delay 2 --retry-connrefused -fsSL "$url" && printf 'x')"; then
    _fvs_fail "ERROR: failed to download the ${label} installer from ${url}"
  fi
  body="${body%x}"
  actual="$(printf '%s' "$body" | sha256sum | awk '{print $1}')"
  if [[ "$actual" != "$expected" ]]; then
    _fvs_fail "$(printf 'ERROR: %s installer checksum MISMATCH — refusing to execute.\n  url:      %s\n  expected: %s\n  actual:   %s\nUpstream may have published a new installer, or the download was tampered with.\nReview the script, then update %s_INSTALLER_SHA256 in scripts/bootstrap.sh.' \
      "$label" "$url" "$expected" "$actual" "$(printf '%s' "$label" | tr '[:lower:]' '[:upper:]')")"
  fi
  printf '%s' "$body"
}

# Traefik plugin catalog refs. install_traefik wires these into the
# `experimental.plugins.<name>.{moduleName,version}` helm values so the
# controller fetches the Yaegi-interpreted plugin source from
# plugins.traefik.io at startup.
#
# CrowdSec bouncer — platform-wide IP-reputation gate, default-on for
# every panel + tenant IngressRoute (the `crowdsec@traefik` Middleware
# in k8s/base/traefik/middlewares-crowdsec.yaml).
CROWDSEC_PLUGIN_MODULE="github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin"
# v1.8.1: in stream mode (ours) a stream's deletions are applied before its new
# decisions, so a replaced ban is no longer deleted, and the stream and metrics
# tickers no longer share a channel. No option renamed or removed; the new
# streamStartupBlock defaults to v1.6.0's synchronous first pull. Existing
# clusters: host-migration 2026.10.23/0004 (the plugin is a Traefik value).
CROWDSEC_PLUGIN_VERSION="v1.8.1"
# ModSecurity-CRS proxy — tenant-opt-in WAF (the `modsecurity-crs@
# traefik` Middleware). NOT fetched from the catalog: the platform carries its
# own copy (k8s/base/traefik/plugins/modsecurity/README.md — upstream v1.6.0
# let any request past the WAF with one header and held bodies in Traefik's
# heap). install_traefik loads it as a LOCAL plugin from the
# traefik-plugin-modsecurity ConfigMap; existing clusters switch over in
# host-migration 2026.10.11/0002. The key stays `modsecurity`, so the
# Middleware CRs are unchanged. Must equal the `import:` in the plugin's
# .traefik.yml (scripts/test-traefik-modsecurity-plugin-migration.sh).
MODSECURITY_PLUGIN_MODULE="github.com/insulahq/insula/traefik-plugins/modsecurity"
# Coraza in-process WAF — DEAD CODE. The smoke test
# established neither the Yaegi vendored path nor the WASM build is
# usable today (see docker/traefik-plugin-coraza/README.md). Empty
# strings here skip the helm flag emission. When upstream stabilises,
# bump these + flip the WAF Middleware ref in annotation-sync.ts /
# ingress-reconciler.ts.
CORAZA_PLUGIN_MODULE=""
CORAZA_PLUGIN_VERSION=""
CERT_MANAGER_CHART_VERSION="v1.22.0"     # defaults ECDSA keys to P-384, so every ECDSA Certificate here sets size: 256; existing clusters: host-migration 2026.12.11/0003. v1.21: ARI + security hardening. The v1.21 chart drops the default tokenrequest RBAC — safe here: our ClusterIssuers are ACME http01/dns01 only (no serviceAccountRef/ambient). Prior: v1.20.3 fixed GHSA-8rvj-mm4h-c258 (ACME solver priv-esc)
SEALED_SECRETS_CHART_VERSION="2.22.0"    # controller v0.41.2: restores hand-edited owned Secrets (#2073), hot-reloads sealing keys (#2034); existing clusters: host-migration 2026.11.3/0001
CNPG_CHART_VERSION="0.30.0"              # CloudNative-PG operator v1.31.0 (latest stable; PG 15-19); existing clusters: host-migration 2026.12.11/0004. Bumped from 0.28.3/v1.29.1: 1.30.0 fixes the barman-cloud WAL-archiver plugin-roll deadlock on the HA switchover path (cnpg#11032/#11059) but does NOT fix the single-instance (instances:1) system-db wedge — that CNPG limitation is reported upstream + tracked separately (node-pin / HA). So this is version hygiene + a partial mitigation, not the wedge fix.
SKIP_CNPG=false                          # --skip-cnpg flag sets this
# SHA-256 of each pinned chart archive, keyed <chart>-<version without v> — the
# `digest` the chart repository's index publishes, cross-checked against a
# `helm pull`. A repository can serve other bytes under a version it already
# published; fetch_pinned_chart refuses them. Bump a chart pin and its digest
# together (CI: ci-chart-digest-check.sh).
declare -A CHART_SHA256=(
  [traefik-43.3.1]="dab046af32b64911ab9be7f5406aefef7547f6a47b226362967c56577a9d4142"
  [cert-manager-1.22.0]="32282a777ad6a5719960dc9792877520bfa209dd5344e27f642860f28bd19301"
  [sealed-secrets-2.22.0]="1ed23bb224652aa6c8477979d4bddccd207205b27b12b120f62f360890c80606"
  [longhorn-1.13.1]="8f1fce6959cb6fd900213d56a2b9ae39764302bfc26f08df6e81d12c7f834f4d"
  [cloudnative-pg-0.30.0]="993da831f6ef8dd38b8d22da88a4c21fc4d5a520c02a1ceee4cde4f593e77c3c"
)
ACME_EMAIL=""
# --acme-server: point cert-manager at a custom ACME directory (test CA like Pebble, or
# an alternate real ACME endpoint) instead of Let's Encrypt. When set, bootstrap creates
# the `acme-custom-http01` ClusterIssuer and pins CLUSTER_ISSUER_NAME to it. Same HTTP-01
# solver shape as the LE issuers, so the REAL ACME issuance path is exercised against a
# different CA. --acme-skip-tls-verify for a test CA whose API cert isn't publicly trusted;
# --acme-ca <pem> to pin a private-but-real CA's bundle instead.
ACME_SERVER=""
ACME_SKIP_TLS_VERIFY=false
ACME_CA_FILE=""
# --trust-ca <pem>: extra root CA(s) platform components must TRUST for their server-side
# https clients (e.g. platform-api → Dex OIDC discovery). Populates the imperatively-created
# platform-extra-ca-trust secret (mounted into platform-api via NODE_EXTRA_CA_CERTS). Needed
# when ingress certs are signed by a private/test CA a public trust store lacks (bootstrap
# --acme-server, e.g. the VM integration tier's Pebble). Also seeds Stalwart's trust (Secret
# stalwart-extra-ca, used by overlays carrying the stalwart-extra-ca component), so a private
# ACME CA can issue the MAIL certificate too. Empty by default → built-in roots only.
TRUST_CA_FILE=""
SKIP_FLUX=false
SKIP_HARDENING=false
SKIP_LONGHORN=false
SKIP_SMOKE=false               # --skip-smoke disables the post-install smoke run
REQUIRE_SMOKE_PASS=false       # --require-smoke-pass makes smoke FAIL fatal (CI use)
SMOKE_WAIT_SECONDS=300         # max wait for Flux Kustomizations to reach Ready
# Verdict carried from run_post_install_smoke into print_summary. Empty = smoke
# did not run (skipped, joining node, script absent), and the report then omits
# the section entirely rather than claiming a result it does not have.
SMOKE_VERDICT=""
SMOKE_ADVICE=""
OPERATOR_AGE_RECIPIENT=""      # public half (age1...) — optional, generated if empty
FORCE_ROTATE_OPERATOR_KEY=false # regenerate + overwrite ConfigMap even if it exists
# --force-domain-change: opt-in to overwriting the existing
# platform-cluster-config ConfigMap when --domain or --env differ from
# the live cluster. Default false makes re-runs with a typo'd --domain
# hard-fail with a clear message instead of silently breaking every
# Ingress / cert / cookie pinned to the old DOMAIN.
FORCE_DOMAIN_CHANGE=false
SECRETS_BUNDLE_PATH=""         # --secrets-bundle <path|http(s) URL> — pre-Flux import
SECRETS_BUNDLE_KEY=""          # --age-key <path> to operator-private.key for decrypt
# DR-bundle bundle-everything restore profiles. Default is the safest:
# only tier-1-platform Secrets land on a fresh cluster, so an unattended
# bootstrap can't overwrite an existing healthy cluster's per-tenant
# state. See scripts/lib/apply-secrets-bundle.sh for the full matrix.
RESTORE_PROFILE="conservative"
RESTORE_DRY_RUN="0"
RESTORE_EXTRACT_TO=""
RESTORE_OVERRIDE_SKIP_AT_RESTORE="0"
# --backup-target-s3-*: optional post-install configuration of the
# Longhorn + DR cluster backup-target. Credentials are NEVER accepted
# on the command line — they MUST come from the env vars
# BACKUP_TARGET_S3_ACCESS_KEY and BACKUP_TARGET_S3_SECRET_KEY. Passing
# them via flags would leak them into `ps`, /proc/<pid>/cmdline, and
# the operator's shell history. When the endpoint flag is empty,
# bootstrap leaves the backup-target unset (admin can configure later
# via the admin panel — same flow used to reach this point before
# these flags existed).
BACKUP_TARGET_S3_ENDPOINT=""    # --backup-target-s3-endpoint  https://...
BACKUP_TARGET_S3_BUCKET=""      # --backup-target-s3-bucket    <name>
BACKUP_TARGET_S3_REGION=""      # --backup-target-s3-region    <region>
BACKUP_TARGET_S3_PREFIX=""      # --backup-target-s3-prefix    <prefix>  (optional)
BACKUP_TARGET_NAME="primary"    # --backup-target-name         <name>    (defaults primary)
MARKER_DIR="/var/lib/hosting-platform"
KUBECONFIG="/etc/rancher/k3s/k3s.yaml"
REPO_URL="https://github.com/insulahq/insula.git"
RELEASE_TAG=""
# --release-source <owner/repo|https://…> (R49): where this cluster fetches releases
# from. Seeds the platform-release-source ConfigMap, which platform-api adopts as
# the saved setting on first start (later changes: Platform Settings → Updates).
RELEASE_SOURCE=""

# ─── Helpers ──────────────────────────────────────────────────────────────────

usage() {
  cat <<'HELPTEXT'
Usage: bootstrap.sh --domain <FQDN> [OPTIONS]                  CREATE a new cluster
       bootstrap.sh --join-as <server|worker> --server <IP> --token <TOKEN> [NODE OPTIONS]
                                                               JOIN an existing one

Server provisioning and platform installation for insula.

SUPPORTED OPERATING SYSTEMS:
  Tier 1 (CI-tested):
    - Debian 12 (bookworm), Debian 13 (trixie)
    - Ubuntu 22.04 LTS (jammy), Ubuntu 24.04 LTS (noble)
  Tier 2 (best-effort, smoke-tested in containers):
    - RHEL 9, Rocky Linux 9, AlmaLinux 9, CentOS Stream 9 / 10
  Rejected (script aborts):
    - CentOS Linux 7 / 8 (EOL — use Rocky/Alma 9 or Debian/Ubuntu)
    - Ubuntu < 22.04, Debian < 12
    - Alpine, Talos, Flatcar, NixOS, anything systemd-less

MODES (decided by flags alone; contradictions fail before the host is touched):
  CREATE  no --join-as. This host becomes the FIRST server of a NEW cluster
          and installs the whole platform. Requires --domain.
  JOIN    --join-as server|worker + --server + --token. This host joins an
          EXISTING cluster and does NODE-LOCAL work only (hardening, firewall,
          k3s, node labels, Longhorn node tag, operator CLI). It never writes
          cluster state — config, manifests, secrets, databases, certificates.
          Cluster-wide flags (--domain, --env, --release-tag, --acme-*,
          --calico-*, --secrets-bundle, --backup-target-*, --skip-flux, …) are
          REFUSED on a join. Pre-enrol the host first (ClusterPendingPeer CR or
          admin panel → Cluster Networking → Pre-Enroll Node): the join checks
          that --server answers and that --token belongs to its cluster.
          A SECOND server makes a 2-member etcd, which is LESS available than
          one server (either down = no control plane). Go 1 → 3 servers, or add
          workers.

JOIN FLAGS:
  --join-as <server|worker>
                         server = control plane (etcd member); worker =
                         kubelet only.
  --server <IP>          An existing node's IP (bare IPv4).
  --token <TOKEN>        /var/lib/rancher/k3s/server/node-token on an
                         existing server. Stored root-only, never on a
                         command line.

OPTIONS:
  --domain <FQDN>        Base domain (CREATE only, required there)
  --node-name <name>     This node's Kubernetes name (default: the hostname).
                         Pinned in k3s's config, so a later hostname change
                         (a provider's cloud-init at reboot) never renames or
                         duplicates the node. An existing node keeps its name.
  --host-tenant-workloads <true|false>
                         Whether this node accepts tenant pods.
                         Workers: defaults true (workers exist to run
                         tenants).
                         Servers: when UNSET (default), bootstrap leaves
                         the insula.host/host-tenant-
                         workloads label unset and platform-api's
                         k8s-sync reconciler stamps the label according
                         to the admin Setting "New SERVER nodes host
                         tenant workloads by default" (defaults ON).
                         When set explicitly to `false` on a server,
                         bootstrap stamps the label = false AND applies
                         the insula.host/server-only:
                         NoSchedule taint so only system pods (Flux,
                         platform-api, etc.) land here — this is the
                         classic dedicated-control-plane setup.
                         When set explicitly to `true` on a server,
                         bootstrap stamps the label = true and removes
                         any pre-existing server-only taint.
  --env <dev|staging|production> Environment (default: production)
  --release-tag <vYYYY.M.PATCH> Production only: release tag for the Flux source
                         (default: v<platform/VERSION> of this checkout)
  --k3s-version <ver>    k3s version (default: v1.31.4+k3s1). The installer
                         is fetched from that release's tag, so a non-default
                         version also needs --k3s-installer-sha256.
  --k3s-installer-sha256 <hex>
                         Digest of the install.sh belonging to a
                         non-default --k3s-version. Required with it: the
                         built-in pin describes one version only, and
                         verifying the wrong one merely looks verified.
  --with-monitoring      DEPRECATED no-op — monitoring is Flux-managed (ADR-051)
  --skip-flux            Skip Flux v2 GitOps
  --skip-hardening       Skip SSH/firewall hardening
  --skip-longhorn        Skip Longhorn storage (use local-path)
  --release-source <owner/repo|https://url>
                         Where this cluster fetches releases from (R49): a
                         GitHub owner/repo, or the https:// root of a release
                         mirror (index.json + one folder per tag; see
                         `insula release mirror`). Used for this node's binary
                         and handed to the platform, which every server then
                         self-upgrades from. Change it later under
                         Platform Settings → Updates. Signatures are still
                         verified against the in-repo key: a source is never
                         trusted.
  --platform-ops-release-base <url|dir>
                         Fetch the signed `insula` binary from this base
                         instead of GitHub Releases — an internal mirror or a
                         local directory holding insula-linux-<arch> + .sig.
                         For air-gapped / mirrored sites. The signature is
                         still verified against the in-repo trust anchor, so a
                         mirror is a convenience, never a trust decision.
  --plain                Plain one-line-per-event output instead of the
                         progress display. Chosen automatically when stdout
                         is not a terminal; pass this to force it on one.
                         The full transcript is written to
                         /var/log/insula-bootstrap.log either way.
  --dry-run              Validate OS + install base packages, then exit
                         before firewall/k3s/Calico/etc. Used by
                         scripts/test-bootstrap-os-matrix.sh in
                         disposable Docker containers. Not for prod.
  --skip-cnpg            Skip CloudNative-PG operator install (M10).
  --skip-smoke           Skip the post-install cluster-network smoke run.
                         Default: smoke runs as advisory (warn-only) at
                         the end of bootstrap on the first server.
  --require-smoke-pass   Make smoke failures FATAL (non-zero exit). Use
                         in CI/automated bootstrap. Without this flag,
                         smoke FAILs are reported but bootstrap exits 0.
  --smoke-wait <sec>     Max seconds to wait for Flux Kustomizations to
                         reach Ready=True before smoke (default: 300).
                         Smoke runs even if the timeout is hit; on a
                         cold first-bootstrap, raise to 600 if you see
                         spurious FAILs from still-reconciling pods.
  --acme-email <email>   Email for Let's Encrypt (default: admin@<domain>)
  --operator-age-recipient <age1...>
                         Public age recipient for operator-held backup
                         encryption. If omitted, a fresh keypair is
                         generated and the PRIVATE KEY is printed to
                         stderr ONCE — save it, it's the only way to
                         decrypt backups. Accepts comma-separated list.
  --force-rotate-operator-key
                         Regenerate the operator keypair even if the
                         ConfigMap already exists (rotation drill).
  --force-domain-change  Allow re-running bootstrap.sh with --domain or
                         --env different from the live cluster's
                         platform-cluster-config. Default behaviour is
                         a hard-fail to prevent accidental DOMAIN
                         clobber that would break every Ingress + cert
                         pinned to the previous value. Use only when
                         a domain rename / env flip is intentional;
                         existing certs + cookies will need re-issuance.
  --secrets-bundle <path|URL>
                         Tier-1 secrets bundle to import BEFORE Flux
                         reconciles. Decrypted with --age-key, then
                         every kubernetes Secret YAML inside is applied
                         so platform-api / Stalwart come up
                         with their pre-existing identities (TLS, JWT
                         signing keys, OIDC client secrets, etc.). Used
                         on a fresh cluster to recover from a previous
                         install's secrets without rotating every
                         dependent service. Path or http(s) URL — URLs
                         are curl-downloaded to a tmp file. The bundle
                         is the artifact downloaded from the System
                         Backup admin UI or the on-host
                         /var/lib/hosting-platform/bundles/ directory.
  --restore-profile <name>
                         Which Secrets to apply from --secrets-bundle:
                         'conservative' (default) — tier-1-platform only.
                         'full' — tier-1 + tier-2 + unclassified.
                         Entries in MANIFEST.json.skipAtRestore are SKIPPED
                         under both unless --override-skip-at-restore.
  --restore-dry-run
                         Log what would be applied; change nothing. Pairs
                         with --restore-extract-to for a real preview.
  --restore-extract-to <dir>
                         Extract decrypted YAMLs to <dir> instead of
                         applying. Honours --restore-profile gating —
                         only files that WOULD be applied land there.
                         Operator must `shred -u` the dir when done.
  --override-skip-at-restore
                         Apply Secrets the bundle marked skip-at-restore
                         anyway. Use only for forensic / replay scenarios.

  --age-key <path>       Operator's age private key for --secrets-bundle.
                         Required if --secrets-bundle is set. The key
                         is read once at import time and never copied
                         to the cluster.

  --backup-target-s3-endpoint <url>
                         If set, configures the Longhorn + DR cluster
                         backup-target via the admin API after install.
                         Required together: --backup-target-s3-bucket,
                         --backup-target-s3-region, and the env vars
                         BACKUP_TARGET_S3_ACCESS_KEY +
                         BACKUP_TARGET_S3_SECRET_KEY (credentials are
                         NEVER accepted via flags so they don't leak
                         into `ps`/cmdline/shell history).
                         Optional: --backup-target-s3-prefix <path>
                                   --backup-target-name <name>
                         Example:
                           export BACKUP_TARGET_S3_ACCESS_KEY=...
                           export BACKUP_TARGET_S3_SECRET_KEY=...
                           bootstrap.sh ... \
                             --backup-target-s3-endpoint https://s3.example.com \
                             --backup-target-s3-bucket my-backups \
                             --backup-target-s3-region eu-central
                         When the endpoint is unset, bootstrap.sh skips
                         this step and the operator can configure the
                         backup-target via the admin panel later.

JOINING (server #2+ or worker):
  --server <ip>          Existing control-plane IP. When --cluster-network-
                         cidr is set on the existing cluster, this MUST
                         be the control-plane's IP within that CIDR
                         (e.g. its NetBird wt0 IP), NOT its public IP.
  --token <token>        k3s join token from /var/lib/rancher/k3s/server/
                         node-token on an existing control-plane.

FIREWALL TRUST (always-on set mode):
  Cluster firewall is always set-mode: cluster-internal control-plane
  ports (6443/8443/10250/5473/2379-2380) gate via the cluster_peers_v{4,6}
  nft sets, converged from kube-API node InternalIPs by the
  firewall-reconciler DaemonSet. Operator-trusted source ranges
  (workstation IPs, private LANs, monitoring scrapers) gate via the
  trusted_ranges_v{4,6} nft sets. Day-2 management of trusted ranges
  is via the admin panel under Settings → Cluster Networking, which
  writes ClusterTrustedRange CRDs that the reconciler converges. At
  bootstrap time use --allow-source to seed the initial entries.

  --allow-source <ip|cidr>
                         Trust this source for full TCP/UDP. Repeatable
                         and comma-tolerant. Accepts:
                           * single IPv4   1.2.3.4         → /32
                           * single IPv6   2001:db8::1     → /128
                           * IPv4 CIDR     10.0.0.0/16
                           * IPv6 CIDR     fd00::/8
                         Examples:
                           --allow-source 198.51.100.7      (workstation)
                           --allow-source 10.0.0.0/16       (private LAN)
                           --allow-source 100.64.0.0/10     (NetBird/Tailscale)
                           --allow-source 1.2.3.4,5.6.7.8   (comma-separated)
                         Optional — bootstrap-time convenience only.
                         Once platform-api is up, manage via the UI.

  --pre-enroll-peer <ip>
                         Pre-authorise a joining node's bare IP in the
                         first-server's cluster_peers_v{4,6} nft sets.
                         Lets the joining node hit :6443 from the moment
                         its k3s.service starts — without this, the join
                         fails with "Get cacerts: context deadline
                         exceeded" until the operator runs
                         /usr/local/bin/peer-firewall-add <IP> manually
                         on the existing peer.
                         Repeatable and comma-tolerant. Bare addresses
                         only (no CIDR; sets are type ipv*_addr):
                           --pre-enroll-peer 10.1.0.4
                           --pre-enroll-peer 192.0.2.116,192.0.2.56
                           --pre-enroll-peer 2a01:4f8:1c17:5d0f::1
                         Pass on the FIRST server bootstrap with one
                         entry per expected joining-node IP; subsequent
                         --join-as server/worker bootstraps then succeed
                         on first try with no operator intervention.

  --ssh-via-mesh <iface>
                         OPT-IN. Replace public 'tcp dport 22 accept'
                         with a scoped rule that only allows SSH from
                         the named interface (e.g. wt0 for NetBird,
                         tailscale0 for Tailscale, wg0 for self-hosted
                         WireGuard) PLUS any source IP/CIDR seeded
                         into trusted_ranges_v{4,6} via --allow-source.
                         Use ONLY when you have console / KVM / cloud
                         rescue access — a wrong interface name will
                         lock you out of SSH on this node.
                         Examples:
                           --ssh-via-mesh wt0
                           --ssh-via-mesh tailscale0
                           --ssh-via-mesh wg0
                         Persists to /etc/hosting-platform/firewall/firewall.conf
                         so the security-probe DaemonSet reports it
                         via the admin panel.

  --cluster-network-cidr <cidr>
                         EXPLICIT k3s --node-ip pinning. When passed, k3s
                         binds and advertises the node's IP from inside
                         this CIDR (e.g. its NetBird wt0 IP) instead of
                         the default-route public IP, and joining nodes
                         must use that private IP as --server.
                         NOT auto-detected: a mesh (wt0/tailscale0) that
                         is merely UP gets firewall-whitelisted but does
                         NOT flip node-ip to private - pass this flag to
                         opt into private-underlay pinning.
                         CONVENIENCE: also added to --allow-source so
                         the host trusts traffic from inside that CIDR.
                         Optional.
  --cluster-network-cidr-v6 <cidr>
                         IPv6 sibling of --cluster-network-cidr. Auto-
                         detected from the mesh interface if unset.
                         Same convenience: also added to --allow-source.
                         Optional.
  --dual-stack           FORCE the cluster to IPv4+IPv6 so IPv6-only
                         clients can reach the panels, API, tenant
                         routes and mail. Requires a usable IPv6
                         address on this node (global preferred, ULA
                         accepted) — refuses to continue without one.
                         k3s cannot change cluster CIDRs after install:
                         turning this on later means re-bootstrapping
                         the node. See docs/roadmap/ROADMAP.md R13.
  --no-dual-stack        FORCE IPv4-only even on a v6-capable host.
                         DEFAULT is AUTO: dual-stack is enabled when
                         this node has a global IPv6 AND that address
                         is provably routable (an HTTPS reachability
                         probe, not just `ip -6 addr`). A bound but
                         unrouted address installs IPv4-only and holds
                         for confirmation, because publishing an AAAA
                         nothing answers on breaks IPv6-only clients
                         outright and costs every dual-stack client a
                         connect timeout — and it cannot be undone
                         without re-bootstrapping.
  --yes, --assume-yes    Never hold for interactive confirmation.
                         Non-TTY runs (--remote, CI) never hold anyway.
  --pod-cidr-v6 <cidr>   Pod IPv6 range for --dual-stack.
  --stalwart-acme-directory <url>
                         ACME directory Stalwart orders its MAIL certificate
                         from. Default: public Let's Encrypt. Use this when the
                         apex is not publicly resolvable — public LE answers
                         NXDOMAIN and the order can never complete, leaving the
                         mail listener on a self-signed cert. NOTE: the value is
                         READ-ONLY once Stalwart has created the provider and the
                         provider cannot be deleted while a Domain links to it,
                         so this must be set at FIRST bootstrap; it cannot be
                         changed on a live cluster. A non-default CA must also be
                         trusted by Stalwart (see the stalwart-extra-ca Kustomize
                         component) and reachable through the mail NetworkPolicy.
                         Default fd42:42::/56 (ULA + natOutgoing).
  --service-cidr-v6 <cidr>
                         Service IPv6 range for --dual-stack.
                         Default fd42:43::/112 (must be /108 or larger).
  --calico-wg-public <true|false>
                         Calico WireGuard (UDP/51821). Default true:
                         public-key auth makes exposure safe AND mesh
                         underlays can't carry Calico's WG endpoint
                         reliably. Set false to scope to trusted_ranges.
  --calico-mtu <bytes>   Pin Calico's pod-network MTU. Default: auto-
                         detect — follows the node-ip underlay
                         decision (mesh ifaces wt0/tailscale0/wg0 only
                         when --cluster-network-cidr pins into the
                         mesh; default-route iface otherwise — a mesh
                         that is merely UP no longer shrinks the MTU)
                         and subtracts 110 (Calico WG 60 + VXLAN 50).
                         Override on mixed-underlay clusters where
                         the smallest expected underlay is on a node
                         that hasn't joined yet. Range: [1280, 8990].
                         Examples: 1380 (1500-byte Ethernet underlay),
                         1310 (NetBird wt0 at 1420), 1170 (Tailscale
                         at 1280).

PRE-REQUISITES (sysadmin, BEFORE running this script):
  Bootstrap does NOT install or enrol VPN/mesh CLIENTS (NetBird,
  Tailscale, etc.). It DOES install kernel WireGuard userland
  (wireguard-tools) since Calico's pod-traffic encryption needs it.
  If you want a private-network underlay for k3s --node-ip pinning,
  bring it up FIRST:
    NetBird:    netbird up --management-url <url> --setup-key <KEY>
    Tailscale:  tailscale up --auth-key tskey-...
    Hetzner / cloud VLAN: attach VLAN at provider level

  AUTO-DETECT: configure_firewall checks for wt0 (NetBird) or
  tailscale0 with an IP in 100.64.0.0/10. If found, --cluster-network-
  cidr defaults to 100.64.0.0/10 and v6 is derived from the
  interface's announced route prefix. The detected CIDR is also added
  to --allow-source as a convenience.

REMOTE MODE:
  --remote <host>        Run on remote server via SSH
  --ssh-key <path>       SSH private key for remote mode
  --ssh-user <user>      SSH user (default: root)

EXAMPLES:

  # ─ CREATE: single server, public-only ──────────────────────────────
  # cluster_peers seeds with self-IP. Operator's workstation IP is
  # added so kubectl works before the admin panel exists.
  ./bootstrap.sh --domain example.test \
    --allow-source 198.51.100.7

  # ─ NetBird-private 3-server HA cluster ─────────────────────────────
  # SYSADMIN, on each node BEFORE running bootstrap:
  #   netbird up --management-url https://vpn.example.com --setup-key <UUID>
  # Auto-detect picks wt0 → 100.64.0.0/10 (also added to allow-source).

  # First server (CREATES the cluster):
  ./bootstrap.sh --domain example.test \
    --allow-source 198.51.100.7

  # Pre-enrol each joining host (on the cluster, or admin panel →
  # Cluster Networking → Pre-Enroll Node), THEN join it.

  # Second AND third server (join over the NetBird wt0 IP, NOT the public
  # IP; add both before relying on HA — 2 servers is less available than 1):
  ./bootstrap.sh --join-as server \
    --server 100.64.1.5 --token K10abc...::server:def...

  # Worker:
  ./bootstrap.sh --join-as worker \
    --server 100.64.1.5 --token K10abc...::server:def...

  # ─ CREATE on a Hetzner private LAN + monitoring scraper ────────────
  ./bootstrap.sh --domain example.test \
    --cluster-network-cidr 10.0.0.0/16 \
    --allow-source 203.0.113.42 \
    --allow-source 198.51.100.0/24

  # ─ Multiple sources (repeatable + comma) ───────────────────────────
  ./bootstrap.sh --domain example.test \
    --allow-source 100.64.0.0/10,fd00::/8 \
    --allow-source 198.51.100.7 \
    --allow-source 2001:db8::42

  # ─ Remote CREATE from a workstation ────────────────────────────────
  ./bootstrap.sh --remote 192.0.2.4 --ssh-key ~/.ssh/id_ed25519 \
    --domain example.test \
    --allow-source 198.51.100.7

  # ─ Remote JOIN from a workstation ──────────────────────────────────
  ./bootstrap.sh --remote 192.0.2.5 --ssh-key ~/.ssh/id_ed25519 \
    --join-as worker --server 192.0.2.4 --token K10abc...::server:def...
HELPTEXT
  exit 0
}

log()   { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }
warn()  { echo "[$(date '+%Y-%m-%d %H:%M:%S')] WARN: $*" >&2; }
error() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] ERROR: $*" >&2; exit 1; }

# --release-source (R49). A GitHub owner/repo, or the https:// root of a release
# mirror. Checked here so a typo fails before anything is installed; platform-api
# applies the full rule again (it refuses loopback and link-local hosts too).
set_release_source() {
  local v="${1%/}"
  # `]` first inside the host bracket so it is literal (IPv6 [..] hosts);
  # POSIX treats a backslash inside brackets as a plain character.
  local repo_re='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
  local dots_re='(^|/)\.+(/|$)'   # a segment of dots only would climb the API path
  local url_re='^https://[][A-Za-z0-9.:-]+(/[A-Za-z0-9._~%/+-]*)?$'
  if [[ "$v" =~ $repo_re && ! "$v" =~ $dots_re ]]; then
    RELEASE_SOURCE="$v"
    PLATFORM_OPS_REPO="${PLATFORM_OPS_REPO:-$v}"; export PLATFORM_OPS_REPO
  elif [[ "$v" =~ $url_re ]]; then
    local host="${v#https://}"; host="${host%%/*}"
    # The host without its port, lowercased, trailing dots dropped (`localhost.` is localhost).
    local name
    if [[ "$host" == \[* ]]; then name="${host%%]*}]"; else name="${host%%:*}"; fi
    name="${name,,}"
    while [[ "$name" == *. ]]; do name="${name%.}"; done
    # curl reads 2130706433, 0x7f.1 and 0177.0.0.1 as 127.0.0.1: an IPv4 address
    # must be four plain decimal numbers to be judged at all.
    local num_re='^(0x[0-9a-f]*|[0-9]+)(\.(0x[0-9a-f]*|[0-9]+))*$'
    local quad_re='^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$'
    if [[ "$name" =~ $num_re && ! "$name" =~ $quad_re ]]; then
      error "--release-source: write an IPv4 address as four plain decimal numbers (got: ${name})"
    fi
    case "$name" in
      localhost|*.localhost|127.*|0.*|169.254.*|'[::]'|'[::1]'|\[fe[89ab]*|\[::ffff:*)
        error "--release-source must not point at this machine or a link-local address: ${v}" ;;
    esac
    RELEASE_SOURCE="$v"
    PLATFORM_OPS_RELEASE_TREE="$v"; export PLATFORM_OPS_RELEASE_TREE
  else
    error "--release-source takes a GitHub owner/repo or an https:// URL without credentials, query or fragment (got: ${1:-<empty>})"
  fi
}

# Hand --release-source to the platform: platform-api adopts a ConfigMap marked
# origin=bootstrap as the saved setting when nothing is saved yet, then owns it.
# An existing ConfigMap is left alone: the cluster already has a source (change
# it under Platform Settings → Updates), and overwriting it would point the hosts
# elsewhere until platform-api next restarts.
seed_release_source_configmap() {
  [[ -n "${RELEASE_SOURCE:-}" ]] || return 0
  if kctl get configmap platform-release-source --namespace=platform >/dev/null 2>&1; then
    log "release source: this cluster already has one — --release-source left it unchanged (Platform Settings → Updates)."
    return 0
  fi
  local data=()
  if [[ "$RELEASE_SOURCE" == https://* ]]; then
    data=(--from-literal=driver=http --from-literal=base="$RELEASE_SOURCE")
  else
    data=(--from-literal=driver=github --from-literal=repo="$RELEASE_SOURCE")
  fi
  if kctl create configmap platform-release-source --namespace=platform "${data[@]}" --dry-run=client -o yaml \
       | kctl annotate --local -f - insula.host/release-source-origin=bootstrap -o yaml \
       | kctl apply -f - >/dev/null; then
    log "release source handed to the platform: ${RELEASE_SOURCE}"
  else
    warn "could not write the platform-release-source ConfigMap — set the release source under Platform Settings → Updates instead."
  fi
}

marker_exists() { [[ -f "${MARKER_DIR}/.${1}" ]]; }
marker_set()    { mkdir -p "$MARKER_DIR"; touch "${MARKER_DIR}/.${1}"; }
marker_clear()  { rm -f "${MARKER_DIR}/.${1}"; }

# ADR-055: the canonical on-disk roots are branded /var/lib/insula + /etc/insula.
# The historical generic roots become back-compat SYMLINKS into the branded ones,
# so every existing code path (host-migration markers, the secrets bundle, the
# cosign anchor, credentials, firewall.conf) writes through unchanged while
# operators get one branded tree. Symlink-based, never a move — so the
# host-migration marker path stays name-stable (a real move would strand markers
# and re-run the whole backlog). Existing nodes get the equivalent via
# host-migration <ver>/NNNN-rebrand-to-insula.sh. MUST run before any write to a
# generic root (marker_set / /etc/platform credentials).
configure_branded_paths() {
  [[ "$DRY_RUN" == true ]] && return 0
  install -d -m 0755 /var/lib/insula
  install -d -m 0700 /etc/insula
  local pair generic branded
  for pair in \
      "/var/lib/platform:/var/lib/insula" \
      "/var/lib/hosting-platform:/var/lib/insula" \
      "/etc/platform:/etc/insula" \
      "/etc/hosting-platform:/etc/insula"; do
    generic="${pair%%:*}"; branded="${pair#*:}"
    # Only create the compat symlink on a clean root. If the generic already
    # exists (fresh-install re-run, or a pre-ADR-055 node), leave it — the
    # rebrand host-migration converts an existing real dir on those.
    [[ -e "$generic" || -L "$generic" ]] || ln -s "$branded" "$generic"
  done
  log "Branded host paths ready (/var/lib/insula + /etc/insula; generic roots symlinked for compat)."
}

# Source the extractable phase library (platform-ops install; future phases).
# scripts/lib/ travels with bootstrap.sh on every supported invocation: the
# git-clone path (sibling on disk) and --remote (SCP'd alongside — see the
# remote block near the top of this file). The standalone `curl | bash`
# one-liner is intentionally no longer supported (clone the repo or use
# --remote); a mandatory sibling lib cannot be satisfied by a single piped file.
BOOTSTRAP_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PHASES_LIB="${BOOTSTRAP_SCRIPT_DIR}/lib/bootstrap-phases.sh"
if [[ ! -r "$PHASES_LIB" ]]; then
  # error() is defined above (the plain logger) and redefined below once the
  # console renderer is loaded; shellcheck 0.11 sees only the later one.
  # shellcheck disable=SC2218
  error "phase library missing at ${PHASES_LIB} — scripts/lib/ must accompany bootstrap.sh (clone the repo or use --remote; the 'curl | bash' one-liner is unsupported)."
fi
# shellcheck source=lib/bootstrap-phases.sh
source "$PHASES_LIB"

# Console renderer. Same sibling-lib guarantee as the phase library above, and
# build-platform-ops.sh packs the whole scripts/lib tree into the SEA, so it
# travels with every supported invocation. Missing it is not fatal — the
# fallbacks below keep a bootstrap runnable, just noisy — because failing an
# install over a cosmetic layer would be a poor trade.
UI_LIB="${BOOTSTRAP_SCRIPT_DIR}/lib/ui.sh"
if [[ -r "$UI_LIB" ]]; then
  # shellcheck source=lib/ui.sh
  source "$UI_LIB"
else
  ui_init() { :; }; ui_phase_total() { :; }; ui_phase() { echo "== $* =="; }
  ui_step() { :; }; ui_ok() { echo "OK: $*"; }; ui_detail() { echo "$*"; }
  ui_warn() { echo "WARN: $*" >&2; }; ui_fail() { echo "ERROR: $*" >&2; }
  ui_summary() { echo "$*"; }; ui_record() { :; }; ui_is_rich() { return 1; }
  # Completion-report emitters. A missing stub here is not cosmetic — under
  # `set -u` an undefined function aborts the run at the summary, i.e. AFTER a
  # successful install, which would read as a late failure.
  ui_banner() { echo "== $* =="; }; ui_section() { echo "$*"; }; ui_line() { echo "$*"; }
fi

# Re-point the three legacy emitters at the renderer. Doing it HERE, at the one
# seam, converts every existing call site (412 log / 100 warn / 71 error) without
# editing any of them — and keeps `error` fatal, which a lot of control flow
# depends on. The timestamp moves to the transcript, where it is useful, and off
# the screen, where it was 20 characters of noise on every line.
UI_LOG_FILE="${UI_LOG_FILE:-/var/log/insula-bootstrap.log}"
ui_init
log()   { ui_detail "$*"; }
warn()  { ui_warn "$*"; }
error() { ui_fail "$*"; ui_summary "Bootstrap failed"; exit 1; }

# Ensure python3 is on PATH, auto-installing it if missing. parse_args validates
# --allow-source / --pre-enroll-peer / --cluster-network-cidr via python3's
# `ipaddress` module BEFORE install_packages runs (and python3 is used widely
# afterwards: node-IP pinning, admin/backup JSON bodies). A minimal base image
# (e.g. the bare debian:N Docker image the OS-matrix harness uses) may lack it at
# that point, so install it directly — the package manager is detectable without
# OS_FAMILY, which check_os hasn't necessarily set yet. Idempotent: a no-op once
# python3 is present (so the common real-host path costs one `command -v`).
# Best-effort: returns non-zero if it still isn't available so the caller emits a
# precise error. `apt-get update` runs ONLY on the missing path (never on a host
# that already has python3).
ensure_python3() {
  command -v python3 >/dev/null 2>&1 && return 0
  if command -v apt-get >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 >/dev/null 2>&1 || true
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q python3 >/dev/null 2>&1 || true
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q python3 >/dev/null 2>&1 || true
  fi
  command -v python3 >/dev/null 2>&1
}

# Parse one --allow-source argument value (comma-tolerant). Each token is
# normalized to a CIDR (/32 for bare IPv4, /128 for bare IPv6) and pushed
# to ALLOW_SOURCE_LIST_V4 or ALLOW_SOURCE_LIST_V6. Hard-fails on
# malformed input BEFORE any nft-grammar concatenation downstream.
parse_allow_source_arg() {
  # python3 is required for the ipaddress validation round-trip below.
  # parse_args runs BEFORE install_packages, so on a minimal image python3 may
  # be absent here — ensure_python3 auto-installs it (the package manager is
  # detectable even before check_os sets OS_FAMILY). Only error if it still
  # can't be made available, rather than the misleading "failed CIDR validation"
  # we'd get if the python heredoc silently produced empty output.
  if ! ensure_python3; then
    error "python3 not found and could not be auto-installed — required for --allow-source CIDR validation. Install python3 (Debian/Ubuntu: apt install python3; RHEL: dnf install python3) and re-run."
  fi
  local raw="$1" tok normalized family
  # IFS is restored on subshell exit; safe inside a function.
  local IFS=','
  for tok in $raw; do
    # Strip both spaces and tabs to canonicalise input. Tabs are not
    # rejected by the regex arms below (their character classes don't
    # include \t), but stripping makes the error message cleaner if a
    # downstream check fires.
    tok="${tok//[[:space:]]/}"
    [[ -z "$tok" ]] && continue
    if [[ "$tok" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      normalized="${tok}/32"; family=v4
    elif [[ "$tok" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/([0-9]|[12][0-9]|3[0-2])$ ]]; then
      normalized="$tok"; family=v4
    elif [[ "$tok" =~ ^[0-9a-fA-F:]+$ && "$tok" == *:* ]]; then
      normalized="${tok}/128"; family=v6
    elif [[ "$tok" =~ ^[0-9a-fA-F:]+/[0-9]{1,3}$ ]]; then
      normalized="$tok"; family=v6
    else
      error "Invalid --allow-source token: '${tok}'. Must be IPv4/v6 address (/32, /128 implied) or CIDR."
    fi
    # Final sanity check via python's ipaddress: catches /33, all-zeros,
    # malformed v6 ranges that the regex above accepts. python3 presence
    # was confirmed at function entry, so an empty result here means
    # the token failed ipaddress.ip_network() — never a missing binary.
    normalized=$(python3 - "$normalized" <<'PYEOF' 2>/dev/null || true
import ipaddress, sys
try:
    n = ipaddress.ip_network(sys.argv[1], strict=False)
    print(str(n))
except Exception:
    sys.exit(1)
PYEOF
    )
    [[ -z "$normalized" ]] && error "Invalid --allow-source token: '${tok}' (failed CIDR validation)."
    if [[ "$family" == v4 ]]; then
      ALLOW_SOURCE_LIST_V4+=("$normalized")
    else
      ALLOW_SOURCE_LIST_V6+=("$normalized")
    fi
  done
}

# Parse one --pre-enroll-peer argument value (comma-tolerant). Each token
# must be a bare IPv4 or IPv6 address (NO CIDR — these go into nft
# `cluster_peers_v{4,6}` sets which are type ipv*_addr, not networks).
# Validates via the same python3 + ipaddress round-trip as
# parse_allow_source_arg so /32 tokens or networks get rejected.
parse_pre_enroll_peer_arg() {
  if ! ensure_python3; then
    error "python3 not found and could not be auto-installed — required for --pre-enroll-peer validation. Install python3 (Debian/Ubuntu: apt install python3; RHEL: dnf install python3) and re-run."
  fi
  local raw="$1" tok normalized family
  local IFS=','
  for tok in $raw; do
    tok="${tok//[[:space:]]/}"
    [[ -z "$tok" ]] && continue
    if [[ "$tok" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      family=v4
    elif [[ "$tok" =~ ^[0-9a-fA-F:]+$ && "$tok" == *:* ]]; then
      family=v6
    else
      error "Invalid --pre-enroll-peer token: '${tok}'. Must be a bare IPv4 or IPv6 address (no CIDR — these are added to nft cluster_peers_v{4,6} sets)."
    fi
    normalized=$(python3 - "$tok" <<'PYEOF' 2>/dev/null || true
import ipaddress, sys
try:
    addr = ipaddress.ip_address(sys.argv[1])
    print(str(addr))
except ValueError:
    sys.exit(1)
PYEOF
)
    if [[ -z "$normalized" ]]; then
      error "Invalid --pre-enroll-peer token: '${tok}' rejected by ipaddress.ip_address validation."
    fi
    if [[ "$family" == "v4" ]]; then
      PRE_ENROLL_PEERS_V4+=("$normalized")
    else
      PRE_ENROLL_PEERS_V6+=("$normalized")
    fi
  done
}

# Flags that configure the CLUSTER, not this host. They belong to the first
# server's create run; the cluster a node joins already has its answer. A join
# carrying one is refused rather than ignored — silently ignoring --domain on a
# join is how an operator ends up believing they reconfigured something.
JOIN_REJECTED_FLAGS=(
  --domain --env --release-tag --release-source
  --acme-email --acme-server --acme-skip-tls-verify --acme-ca --trust-ca
  --stalwart-acme-directory --stalwart-external-ip
  --calico-wg-public --calico-mtu
  --with-monitoring --skip-monitoring --skip-flux --skip-longhorn --skip-cnpg
  --skip-smoke --require-smoke-pass --smoke-wait
  --operator-age-recipient --force-rotate-operator-key --force-domain-change
  --secrets-bundle --age-key --restore-profile --restore-dry-run
  --restore-extract-to --override-skip-at-restore
  --backup-target-s3-endpoint --backup-target-s3-bucket --backup-target-s3-region
  --backup-target-s3-prefix --backup-target-name
  --pre-enroll-peer
)

# resolve_bootstrap_mode — create vs join, from flags alone (see BOOTSTRAP_MODE).
# Fails loudly on every ambiguous or contradictory combination so nothing on
# the host — let alone the cluster — is touched by a mistyped command line.
resolve_bootstrap_mode() {
  if [[ -n "$NODE_ROLE" ]]; then
    if [[ "$NODE_ROLE" != "server" && "$NODE_ROLE" != "worker" ]]; then
      error "Invalid --join-as: '${NODE_ROLE}'. Must be 'server' or 'worker'. To create a NEW cluster, omit --join-as."
    fi
    if [[ -z "$K3S_SERVER_IP" || -z "$K3S_TOKEN" ]]; then
      error "--join-as ${NODE_ROLE} joins an EXISTING cluster and needs both --server <existing-node-ip> and --token <node-token> (on an existing server: cat /var/lib/rancher/k3s/server/node-token).
To create a NEW cluster on this host, omit --join-as:  bootstrap.sh --domain <apex> ..."
    fi
    local flag rejected bad=()
    for flag in "${PASSED_FLAGS[@]}"; do
      for rejected in "${JOIN_REJECTED_FLAGS[@]}"; do
        if [[ "$flag" == "$rejected" ]] && [[ " ${bad[*]} " != *" ${flag} "* ]]; then
          bad+=("$flag")
        fi
      done
    done
    if (( ${#bad[@]} > 0 )); then
      error "Refusing to join with cluster-wide flag(s): ${bad[*]}
A join only prepares THIS host — it never changes cluster state, and the cluster
already has these settings from its first server. Drop them and re-run."
    fi
    BOOTSTRAP_MODE="join"
    return 0
  fi
  if [[ -n "$K3S_SERVER_IP" || -n "$K3S_TOKEN" ]]; then
    error "--server/--token join an EXISTING cluster and require --join-as server|worker.
To create a NEW cluster on this host instead, drop --server and --token."
  fi
  NODE_ROLE="server"
  BOOTSTRAP_MODE="create"
  if [[ -z "$PLATFORM_DOMAIN" ]]; then
    error "Creating a new cluster requires --domain. Example: bootstrap.sh --domain example.test
(To JOIN an existing cluster: --join-as server|worker --server <existing-node-ip> --token <node-token>.)"
  fi
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    [[ "$1" == --* ]] && PASSED_FLAGS+=("$1")
    case "$1" in
      --join-as)         NODE_ROLE="$2"; shift 2 ;;
      --node-name)       NODE_NAME_FLAG="$2"; shift 2 ;;
      --host-tenant-workloads) HOST_CLIENT_WORKLOADS="$2"; shift 2 ;;
      --env)             PLATFORM_ENV="$2"; shift 2 ;;
      --release-tag)     RELEASE_TAG="$2"; shift 2 ;;
      --domain)          PLATFORM_DOMAIN="$2"; shift 2 ;;
      --server)          K3S_SERVER_IP="$2"; shift 2 ;;
      --token)           K3S_TOKEN="$2"; shift 2 ;;
      --k3s-version)     K3S_VERSION="$2"; shift 2 ;;
      --k3s-installer-sha256) K3S_INSTALLER_SHA256_OVERRIDE="$2"; shift 2 ;;
      # Explicit flag drives BOTH roles: node-ip pin (NODEIP_PIN_CIDR)
      # AND firewall whitelist (CLUSTER_NETWORK_CIDR). Auto-detect only
      # ever sets the firewall var, never the pin var.
      --cluster-network-cidr) CLUSTER_NETWORK_CIDR="$2"; NODEIP_PIN_CIDR="$2"; shift 2 ;;
      --cluster-network-cidr-v6) CLUSTER_NETWORK_CIDR_V6="$2"; NODEIP_PIN_CIDR_V6="$2"; shift 2 ;;
      --dual-stack) DUAL_STACK=true; shift ;;
      # Needed the moment the default stopped being "off": an operator on a
      # v6-capable host must be able to pin IPv4-only without argument.
      --no-dual-stack) DUAL_STACK=false; shift ;;
      # Skip the interactive holds (see hold_for_operator). Required for any
      # automated interactive run; non-TTY installs never hold regardless.
      --yes|--assume-yes) ASSUME_YES=true; shift ;;
      --pod-cidr-v6) POD_CIDR_V6="$2"; shift 2 ;;
      # A FLAG, not just the env var: --remote forwards CLI args only (it
      # base64s them and re-execs on the target), so an exported
      # STALWART_ACME_DIRECTORY never reaches a remote bootstrap — and remote is
      # how the VM tier and most real installs run.
      --stalwart-acme-directory) STALWART_ACME_DIRECTORY="$2"; shift 2 ;;
      --service-cidr-v6) SERVICE_CIDR_V6="$2"; shift 2 ;;
      --allow-source)    parse_allow_source_arg "$2"; shift 2 ;;
      --pre-enroll-peer) parse_pre_enroll_peer_arg "$2"; shift 2 ;;
      --ssh-via-mesh)    SSH_VIA_MESH_IFACE="$2"; shift 2 ;;
      --calico-wg-public) CALICO_WG_PUBLIC="$2"; shift 2 ;;
      --calico-mtu)      CALICO_MTU="$2"; shift 2 ;;
      --with-monitoring) warn "Deprecated flag '--with-monitoring' ignored — monitoring is Flux-managed now (k8s/base/monitoring, ADR-051). See docs/operations/MONITORING_OBSERVABILITY.md."; shift ;;
      --skip-monitoring) shift ;; # Deprecated no-op — monitoring is Flux-managed (ADR-051)
      --skip-flux)       SKIP_FLUX=true; shift ;;
      --skip-hardening)  SKIP_HARDENING=true; shift ;;
      --dry-run)         DRY_RUN=true; shift ;;
      # Where to fetch the signed `insula` binary from, instead of this repo's
      # GitHub Releases. Accepts an https base URL or a local directory holding
      # insula-linux-<arch> + .sig.
      #
      # Production value, not just a test hook: an air-gapped or
      # policy-constrained site mirrors releases internally and has no route to
      # github.com. Until now bootstrap had no way to be told that, so those
      # installs silently ended up with no `insula` binary on the node — no
      # self-upgrade timer and no host-config converger — because the fetch
      # fails soft by design.
      #
      # The signature is still verified against the in-repo trust anchor, so a
      # mirror is a CONVENIENCE, never a trust decision: a tampered mirror fails
      # verification exactly as a tampered release would.
      --platform-ops-release-base)
                         PLATFORM_OPS_RELEASE_BASE="$2"; export PLATFORM_OPS_RELEASE_BASE; shift 2 ;;
      --release-source)  set_release_source "${2:-}"; shift 2 ;;
      # Force the plain, one-line-per-event renderer even on a terminal. For
      # piping into a pager or a log collector that would otherwise be fed
      # cursor movement and colour codes. Auto-detection already picks plain
      # when stdout is not a TTY, so this is only needed to override a TTY.
      --plain)           UI_MODE=plain; ui_init; shift ;;
      --skip-vpn)        shift ;; # Deprecated — bootstrap no longer installs VPN tools; sysadmin responsibility
      --netbird-management-url|--netbird-setup-key)
                         warn "Deprecated flag '$1' ignored — bring up NetBird/Tailscale BEFORE running bootstrap. See docs/operations/CLUSTER_NETWORK.md."
                         shift 2 ;;
      --skip-longhorn)   SKIP_LONGHORN=true; shift ;;
      --skip-cnpg)       SKIP_CNPG=true; shift ;;
      --skip-smoke)      SKIP_SMOKE=true; shift ;;
      --require-smoke-pass) REQUIRE_SMOKE_PASS=true; shift ;;
      --smoke-wait)      SMOKE_WAIT_SECONDS="$2"; shift 2 ;;
      --acme-email)      ACME_EMAIL="$2"; shift 2 ;;
      --acme-server)     ACME_SERVER="$2"; CLUSTER_ISSUER_NAME="acme-custom-http01"; shift 2 ;;
      --acme-skip-tls-verify) ACME_SKIP_TLS_VERIFY=true; shift ;;
      --acme-ca)         ACME_CA_FILE="$2"; shift 2 ;;
      --trust-ca)        TRUST_CA_FILE="$2"; shift 2 ;;
      --operator-age-recipient) OPERATOR_AGE_RECIPIENT="$2"; shift 2 ;;
      --force-rotate-operator-key) FORCE_ROTATE_OPERATOR_KEY=true; shift ;;
      --force-domain-change) FORCE_DOMAIN_CHANGE=true; shift ;;
      --secrets-bundle)  SECRETS_BUNDLE_PATH="$2"; shift 2 ;;
      --age-key)         SECRETS_BUNDLE_KEY="$2"; shift 2 ;;
      --restore-profile) RESTORE_PROFILE="$2"; shift 2 ;;
      --restore-dry-run) RESTORE_DRY_RUN="1"; shift ;;
      --restore-extract-to) RESTORE_EXTRACT_TO="$2"; shift 2 ;;
      --override-skip-at-restore) RESTORE_OVERRIDE_SKIP_AT_RESTORE="1"; shift ;;
      --backup-target-s3-endpoint) BACKUP_TARGET_S3_ENDPOINT="$2"; shift 2 ;;
      --backup-target-s3-bucket)   BACKUP_TARGET_S3_BUCKET="$2"; shift 2 ;;
      --backup-target-s3-region)   BACKUP_TARGET_S3_REGION="$2"; shift 2 ;;
      --backup-target-s3-prefix)   BACKUP_TARGET_S3_PREFIX="$2"; shift 2 ;;
      --backup-target-name)        BACKUP_TARGET_NAME="$2"; shift 2 ;;
      --stalwart-external-ip)      STALWART_EXTERNAL_IP_OVERRIDE="$2"; shift 2 ;;
      --help|-h)         usage ;;
      *)                 error "Unknown option: $1" ;;
    esac
  done

  # Decides create vs join (and sets NODE_ROLE=server for a create) BEFORE any
  # role-dependent default below reads NODE_ROLE.
  resolve_bootstrap_mode

  # Resolve HOST_CLIENT_WORKLOADS default.
  #
  # Workers: hardcoded true. Migration 0046's column default + the
  # admin Setting `newServerHostsClientWorkloads` both default TRUE,
  # and workers exist precisely to run tenant workloads.
  #
  # Servers: leave UNSET when the operator didn't pass an explicit
  # --host-tenant-workloads. apply_node_labels_and_taints will then
  # skip stamping the insula.host/host-tenant-workloads
  # label and the server-only NoSchedule taint, leaving the node
  # unlabelled for platform-api's k8s-sync reconciler. That
  # reconciler (backend/src/modules/nodes/k8s-sync.ts) reads the
  # admin Setting + applies its boolean value to every server node
  # without an explicit label. The Setting defaults to ON
  # ("New SERVER nodes host client workloads by default") so a
  # vanilla bootstrap produces a server that accepts tenant pods —
  # matching what the admin UI promises.
  #
  # Historical note: prior to, this block hardcoded
  # HOST_CLIENT_WORKLOADS=false for the server role, which
  # contradicted both the column default and the Setting toggle.
  # The stamped label then prevented k8s-sync from ever applying the
  # Setting (sync skips operator-stamped labels by design). Result:
  # the admin UI toggle was effectively dead code for bootstrap-
  # created nodes. Operators wanting the old behaviour now opt in
  # explicitly with `--host-tenant-workloads=false`.
  if [[ -z "$HOST_CLIENT_WORKLOADS" ]]; then
    if [[ "$NODE_ROLE" == "worker" ]]; then
      HOST_CLIENT_WORKLOADS="true"
    fi
    # Server + unset: leave empty. Reconciler applies the Setting.
  fi
  if [[ -n "$HOST_CLIENT_WORKLOADS" && "$HOST_CLIENT_WORKLOADS" != "true" && "$HOST_CLIENT_WORKLOADS" != "false" ]]; then
    error "Invalid --host-tenant-workloads: ${HOST_CLIENT_WORKLOADS}. Must be 'true' or 'false'."
  fi

  if [[ "$PLATFORM_ENV" != "dev" && "$PLATFORM_ENV" != "staging" && "$PLATFORM_ENV" != "production" ]]; then
    error "Invalid --env: ${PLATFORM_ENV}. Must be 'dev', 'staging', or 'production'."
  fi

  # ACME/Let's Encrypt registration email defaults to the platform admin
  # address (admin@<domain>) so --acme-email is never a required flag — the
  # cert-manager ClusterIssuer (le_email) + fresh-install support-email both
  # fall back to this same value. Pass --acme-email only to override. Only a
  # create carries --domain; a join refuses it (resolve_bootstrap_mode).
  if [[ -z "$ACME_EMAIL" && -n "$PLATFORM_DOMAIN" ]]; then
    ACME_EMAIL="admin@${PLATFORM_DOMAIN}"
  fi

  # Validate CLUSTER_NETWORK_CIDR shape if set. Tight regex: 4 octets +
  # /0–32 prefix. Also defends the python3 / nft heredocs downstream
  # against shell-interpolated content.
  if [[ -n "$CLUSTER_NETWORK_CIDR" ]] \
     && [[ ! "$CLUSTER_NETWORK_CIDR" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/([0-9]|[12][0-9]|3[0-2])$ ]]; then
    error "Invalid --cluster-network-cidr: '${CLUSTER_NETWORK_CIDR}'. Must be IPv4 CIDR (e.g. 100.64.0.0/10)."
  fi

  # Dual-stack shape + feasibility. Validated here (arg-parse time) rather than
  # at install time so an impossible request fails BEFORE the first mutation
  # instead of half-way through a k3s install that cannot be re-run with
  # different CIDRs.
  # Turn `auto` into a hard true/false first, so an auto-enabled dual-stack gets
  # exactly the same CIDR validation an explicit --dual-stack does.
  resolve_dual_stack

  if [[ "$DUAL_STACK" == true ]]; then
    if [[ ! "$POD_CIDR_V6" =~ ^[0-9a-fA-F:]+/[0-9]{1,3}$ ]]; then
      error "Invalid --pod-cidr-v6: '${POD_CIDR_V6}'. Must be an IPv6 CIDR (e.g. fd42:42::/56)."
    fi
    if [[ ! "$SERVICE_CIDR_V6" =~ ^[0-9a-fA-F:]+/[0-9]{1,3}$ ]]; then
      error "Invalid --service-cidr-v6: '${SERVICE_CIDR_V6}'. Must be an IPv6 CIDR (e.g. fd42:43::/112)."
    fi
    # Kubernetes refuses a service CIDR larger than /108.
    local svc_v6_prefix="${SERVICE_CIDR_V6##*/}"
    if (( svc_v6_prefix < 108 )); then
      error "Invalid --service-cidr-v6: '${SERVICE_CIDR_V6}'. Kubernetes caps the IPv6 service CIDR at /108 or smaller-ranged; use e.g. fd42:43::/112."
    fi
    if ! detect_node_ipv6 >/dev/null 2>&1; then
      error "--dual-stack requires an IPv6 address on this node, but none was found (global or ULA, on a non-VPN interface). Bring IPv6 up on the host first — 'ip -6 addr show scope global' must list an address — or drop --dual-stack to install IPv4-only."
    fi
  fi

  # Validate CLUSTER_NETWORK_CIDR_V6 shape if set. Permissive regex —
  # nft will reject malformed values at apply time; we only block shell-
  # injection-shaped input.
  if [[ -n "$CLUSTER_NETWORK_CIDR_V6" ]] \
     && [[ ! "$CLUSTER_NETWORK_CIDR_V6" =~ ^[0-9a-fA-F:]+/[0-9]{1,3}$ ]]; then
    error "Invalid --cluster-network-cidr-v6: '${CLUSTER_NETWORK_CIDR_V6}'. Must be IPv6 CIDR (e.g. fd7a:115c:a1e0::/48)."
  fi

  # Validate CALICO_WG_PUBLIC.
  if [[ "$CALICO_WG_PUBLIC" != "true" && "$CALICO_WG_PUBLIC" != "false" ]]; then
    error "Invalid --calico-wg-public: '${CALICO_WG_PUBLIC}'. Must be 'true' or 'false'."
  fi

  # Validate CALICO_MTU when provided. Empty = auto-detect at install
  # time (see detect_calico_mtu). Non-empty must be an integer in
  # [1280, 8990] — IPv6 minimum link MTU at the low end, jumbo-frame
  # underlay headroom at the high end.
  if [[ -n "$CALICO_MTU" ]]; then
    if ! [[ "$CALICO_MTU" =~ ^[0-9]+$ ]]; then
      error "Invalid --calico-mtu: '${CALICO_MTU}'. Must be a positive integer."
    fi
    if (( CALICO_MTU < 1280 || CALICO_MTU > 8990 )); then
      error "Invalid --calico-mtu: ${CALICO_MTU}. Must be in [1280, 8990] (IPv6 min link MTU through jumbo-frame headroom)."
    fi
  fi

  # CONVENIENCE: when --cluster-network-cidr{,-v6} is set explicitly,
  # also add it to allow-source so the operator doesn't have to repeat
  # the same CIDR twice. Auto-detected values are added later in
  # configure_firewall after detection runs.
  if [[ -n "$CLUSTER_NETWORK_CIDR" ]]; then
    parse_allow_source_arg "$CLUSTER_NETWORK_CIDR"
  fi
  if [[ -n "$CLUSTER_NETWORK_CIDR_V6" ]]; then
    parse_allow_source_arg "$CLUSTER_NETWORK_CIDR_V6"
  fi

  # GUARD: --calico-wg-public=false scopes WireGuard 51821 to
  # @trusted_ranges_v{4,6}. If both lists are empty (no --allow-source,
  # no --cluster-network-cidr, no auto-detected mesh interface), WG
  # becomes unreachable from every source and Calico's pod-traffic
  # encryption silently fails. Warn loud — auto-detect at firewall-
  # render time may still populate the lists, in which case the warning
  # is benign; but a no-mesh single-node cluster with this flag set is
  # almost certainly a misconfiguration.
  if [[ "$CALICO_WG_PUBLIC" == "false" \
        && ${#ALLOW_SOURCE_LIST_V4[@]} -eq 0 \
        && ${#ALLOW_SOURCE_LIST_V6[@]} -eq 0 ]]; then
    warn "--calico-wg-public=false with no --allow-source / --cluster-network-cidr: trusted_ranges may be empty after auto-detect, in which case WireGuard port 51821 becomes unreachable from all sources. If you intend this, ignore. Otherwise add --allow-source <CIDR>."
  fi

  # Validate K3S_SERVER_IP shape if set. Same defence-in-depth — the
  # python pre-flight uses this value via env-var (not interpolation),
  # but tighter validation keeps error messages clear.
  if [[ -n "$K3S_SERVER_IP" ]] \
     && [[ ! "$K3S_SERVER_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    error "Invalid --server: '${K3S_SERVER_IP}'. Must be a bare IPv4 address (no scheme, no port)."
  fi

  return 0
}

check_root() {
  [[ "$(id -u)" -eq 0 ]] || error "This script must be run as root."
}

# OS_FAMILY is set by check_os and consumed by install_packages.
# Values: "debian" (apt path) or "rhel" (dnf path).
OS_FAMILY=""
# OS_VARIANT differentiates within a family when install paths diverge.
# Currently used to flag Amazon Linux 2023 in the rhel family — AL2023
# has no EPEL / no CRB and ships fail2ban/age/wireguard-tools in core.
OS_VARIANT=""

check_os() {
  if [[ ! -f /etc/os-release ]]; then
    error "Cannot detect OS — /etc/os-release missing. Supported: Debian 12+, Ubuntu 22.04+, RHEL/Rocky/AlmaLinux/CentOS-Stream 9+."
  fi
  # shellcheck source=/dev/null
  source /etc/os-release

  local major
  major="${VERSION_ID%%.*}"

  case "$ID" in
    debian)
      if [[ -z "${major:-}" ]] || (( major < 12 )); then
        error "Debian ${VERSION_ID:-unknown} is unsupported. Use Debian 12 (bookworm) or 13 (trixie)."
      fi
      OS_FAMILY=debian
      ;;
    ubuntu)
      if [[ -z "${major:-}" ]] || (( major < 22 )); then
        error "Ubuntu ${VERSION_ID:-unknown} is unsupported. Use 22.04 LTS or 24.04 LTS."
      fi
      OS_FAMILY=debian
      ;;
    rocky|almalinux|rhel)
      if [[ -z "${major:-}" ]] || (( major < 9 )); then
        error "${NAME:-$ID} ${VERSION_ID:-unknown} is unsupported. Use the 9.x series."
      fi
      OS_FAMILY=rhel
      ;;
    centos)
      # Reject classic CentOS Linux (7/8 — both EOL). Accept CentOS Stream 9+
      # which advertises "CentOS Stream" in NAME and stays current with RHEL.
      if [[ "${NAME:-}" != *"Stream"* ]]; then
        error "Classic CentOS Linux is end-of-life. Use Rocky/AlmaLinux/CentOS Stream 9+ or Debian/Ubuntu."
      fi
      if [[ -z "${major:-}" ]] || (( major < 9 )); then
        error "CentOS Stream ${VERSION_ID:-unknown} is unsupported. Use Stream 9 or 10."
      fi
      OS_FAMILY=rhel
      ;;
    amzn)
      # Amazon Linux 2023 (AL2023) only — AL2 reaches EOL
      # and doesn't ship modern enough kernels for Calico WireGuard
      # without manual backports. AL2023's VERSION_ID is "2023".
      if [[ "${VERSION_ID:-}" != "2023" ]]; then
        error "${NAME:-$ID} ${VERSION_ID:-unknown} is unsupported. Use Amazon Linux 2023 — AL2 is EOL on 2026-06-30."
      fi
      OS_FAMILY=rhel
      OS_VARIANT=amzn2023
      ;;
    *)
      error "Unsupported OS '${ID:-unknown}' (${PRETTY_NAME:-?}). Supported: Debian 12+, Ubuntu 22.04+, RHEL/Rocky/AlmaLinux 9+, CentOS Stream 9+, Amazon Linux 2023."
      ;;
  esac

  log "Detected OS: ${PRETTY_NAME} (family=${OS_FAMILY})"
}

# ─── Phase 1: Server Hardening ───────────────────────────────────────────────

harden_ssh() {
  if [[ "$SKIP_HARDENING" == true ]]; then
    log "Skipping SSH hardening (--skip-hardening)."
    return 0
  fi
  if marker_exists "ssh-hardened"; then
    log "SSH already hardened, skipping."
    return 0
  fi

  log "Hardening SSH configuration..."
  local sshd_config="/etc/ssh/sshd_config"

  cp "$sshd_config" "${sshd_config}.bak.$(date +%s)"

  sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' "$sshd_config"
  sed -i 's/^#\?ChallengeResponseAuthentication.*/ChallengeResponseAuthentication no/' "$sshd_config"
  sed -i 's/^#\?PubkeyAuthentication.*/PubkeyAuthentication yes/' "$sshd_config"
  sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin prohibit-password/' "$sshd_config"
  sed -i 's/^#\?X11Forwarding.*/X11Forwarding no/' "$sshd_config"

  sshd -t || { error "Invalid sshd_config after modification"; }

  # Service name varies across distros: 'ssh.service' on Debian/Ubuntu,
  # 'sshd.service' on RHEL/Rocky/Alma/CentOS-Stream. Try both — only
  # one of the two is present per host. Failing on a known-good
  # sshd_config because of a unit-name guess would be an obvious bug.
  if systemctl list-unit-files ssh.service >/dev/null 2>&1; then
    systemctl reload ssh.service
  elif systemctl list-unit-files sshd.service >/dev/null 2>&1; then
    systemctl reload sshd.service
  else
    error "No ssh / sshd systemd unit found — cannot reload OpenSSH."
  fi

  marker_set "ssh-hardened"
  log "SSH hardened."
}

# Traefik's JSON access log (/var/log/traefik/access.log, a hostPath written by
# the Traefik DaemonSet on EVERY node and tailed by the CrowdSec agent) is kept
# 30 days and reaped after that: rotated daily — earlier once it passes 200M,
# checked hourly — and compressed. copytruncate because Traefik holds the file
# open (it reopens only on SIGUSR1) and the agent tails the same path.
#
# Was hourly/`rotate 7` (≈7 hours kept) and installed ONLY by host-migration
# 2026.9.9/0002 — so fresh installs had no rotation at all once their ledger is
# baselined. The three heredocs below are the contract: host-migration
# 2026.10.3/0003-traefik-access-log-retention.sh carries an identical copy for
# existing nodes, and scripts/test-traefik-access-log-values.sh diffs them.
configure_traefik_access_log_rotation() {
  install -d -m 0755 /etc/logrotate.d /var/lib/logrotate
  cat > /etc/logrotate.d/insula-traefik-access <<'TRAEFIKLOGROTATE'
/var/log/traefik/access.log {
    daily
    rotate 30
    maxage 30
    maxsize 200M
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
    su root root
}
TRAEFIKLOGROTATE
  chmod 0644 /etc/logrotate.d/insula-traefik-access
  cat > /etc/systemd/system/insula-traefik-logrotate.service <<'TRAEFIKLOGROTATESERVICE'
[Unit]
Description=Rotate the Traefik access log (Insula)
Documentation=https://github.com/insulahq/insula

[Service]
Type=oneshot
ExecStart=/usr/sbin/logrotate -s /var/lib/logrotate/insula-traefik.status /etc/logrotate.d/insula-traefik-access
TRAEFIKLOGROTATESERVICE
  cat > /etc/systemd/system/insula-traefik-logrotate.timer <<'TRAEFIKLOGROTATETIMER'
[Unit]
Description=Hourly Traefik access-log rotation check (Insula)

[Timer]
OnCalendar=hourly
Persistent=true
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
TRAEFIKLOGROTATETIMER
  systemctl daemon-reload
  systemctl enable --now insula-traefik-logrotate.timer >/dev/null 2>&1 \
    || warn "could not enable insula-traefik-logrotate.timer — the distro's daily logrotate still rotates the access log."
  log "Traefik access log: rotated daily (200M cap, hourly check), kept 30 days."
}

configure_node_logging_caps() {
  # Cap node-side log + dump growth so a crashlooping container or
  # noisy daemon can't fill the host disk and trigger kubelet's
  # eviction-hard threshold (which pulls Longhorn-csi-plugin off the
  # node and brings tenant PVCs down with it).
  #
  # Three sources of unbounded growth, three caps:
  #
  # 1. core dumps. The worker incident: Calico Felix
  #      crash-looped for 10 days; kernel default core_pattern=core
  #      wrote ~5000 × 5.7MB core files into the calico-node container's
  #      writable layer until the worker hit DiskPressure. Fix:
  #      core_pattern=|/bin/false drops dumps on the floor (matches
  #      `ulimit -c 0`). Operators who need real cores can override
  #      via /etc/sysctl.d/99-platform-cores.conf.
  #
  #   2. systemd journal. Default unit on Debian is "auto-detected"
  #      which can grow to 4GB+ on a busy node. Cap to 2GB so a
  #      log-spam loop is bounded.
  #
  #   3. logrotate / /var/log/calico. Calico's host-mounted log volume
  #      is rotated by the calico-node DaemonSet itself, but only when
  #      the pod is healthy. If the pod is stuck (image-pull, OOMKill
  #      loop) logs grow unbounded. Add a host-side daily rotate so
  #      they're capped regardless of pod state.
  if [[ "$SKIP_HARDENING" == true ]]; then
    log "Skipping node-logging caps (--skip-hardening)."
    return 0
  fi
  if marker_exists "node-logging-caps"; then
    log "Node logging caps already configured, skipping."
    return 0
  fi

  log "Configuring node-side logging caps (cores, journald, calico logs)..."

  # 1. core dumps: drop by default
  install -d -m 0755 /etc/sysctl.d
  cat > /etc/sysctl.d/99-platform-no-core-dumps.conf <<'EOF'
# Drop core dumps on the floor. Set by bootstrap.sh
# (configure_node_logging_caps). Override by deleting this file
# and setting core_pattern manually if you genuinely need cores
# for a specific debug session — but watch the disk.
kernel.core_pattern = |/bin/false
EOF
  sysctl --system >/dev/null

  install -d -m 0755 /etc/security/limits.d
  cat > /etc/security/limits.d/99-platform-no-cores.conf <<'EOF'
# Belt + suspenders for kernel.core_pattern=|/bin/false above.
* soft core 0
* hard core 0
root soft core 0
root hard core 0
EOF

  # 2. journald cap
  install -d -m 0755 /etc/systemd/journald.conf.d
  cat > /etc/systemd/journald.conf.d/99-platform-cap.conf <<'EOF'
[Journal]
# Cap journald to 2GB. Default is auto-detected (≤ 4GB on Debian)
# which is too much for a 38GB Hetzner CX21. Operators who need
# more journal history should override per-host.
SystemMaxUse=2G
SystemKeepFree=4G
SystemMaxFileSize=128M
RuntimeMaxUse=200M
EOF
  systemctl restart systemd-journald.service || true

  # 3. logrotate for /var/log/calico (host-mounted by calico-node)
  install -d -m 0755 /etc/logrotate.d
  cat > /etc/logrotate.d/calico <<'EOF'
/var/log/calico/*.log /var/log/calico/*/*.log {
  daily
  rotate 5
  size 50M
  compress
  delaycompress
  missingok
  notifempty
  copytruncate
  su root root
}
EOF

  marker_set "node-logging-caps"
  log "Node logging caps configured (cores=disabled, journal=2GB cap, calico=daily rotate)."
}

configure_memory_protection() {
  # Node memory-pressure protection:
  #
  #   1. NO swap, ever. Etcd + CNPG Postgres + Longhorn share every
  #      node; paging turns a fast, alertable pod OOM-kill into
  #      un-alertable node-wide thrash (missed etcd heartbeats, WAL
  #      fsync stalls, Longhorn engine timeouts that can fault
  #      volumes) — and with the default NoSwap kubelet behavior pods
  #      get zero swap anyway, so a swapfile only masks pressure from
  #      the eviction manager. Swap being ON is treated as host drift:
  #      swapoff + comment the fstab entries. `platform-ops cluster
  #      doctor` flags it too.
  #
  #   2. Earlier, tenant-first kubelet eviction instead. The sizing
  #      model deliberately overcommits (requests << limits), so the
  #      kubelet must shed tenant pods BEFORE the kernel OOM killer
  #      picks a victim (which can be k3s or postgres). Written as a
  #      k3s config.yaml.d drop-in (NOT more --kubelet-arg flags) so
  #      servers and agents share one file and host-migration
  #      2026.7.2/0001 can converge existing nodes with the identical
  #      content. `kubelet-arg+:` APPENDS to the CLI-provided args.
  #
  #      eviction-hard REPLACES kubelet's whole default map, so the
  #      nodefs/imagefs disk-pressure defaults are restated — the
  #      platform relies on DiskPressure eviction (see
  #      configure_node_logging_caps).
  #
  #      system-reserved shrinks Node Allocatable (default
  #      enforceNodeAllocatable=pods — no cgroup enforcement on the
  #      system slice, so it cannot OOM host daemons) reserving
  #      headroom for k3s/etcd/sshd/journald.
  #
  #      Eviction ORDER (tenants first) comes from the
  #      platform-critical PriorityClass on system workloads
  #      (k8s/base/priorityclass.yaml) — kubelet evicts
  #      exceeds-requests pods by ascending priority, and tenant pods
  #      run at priority 0.
  # Check the ARTIFACT, not just the marker. /var/lib/insula survives a
  # destroy-cluster wipe (it holds the age-encrypted secrets bundle, so it must),
  # but the drop-in lives under /etc/rancher, which does not. A wipe +
  # re-bootstrap therefore hit a stale "memory-protection" marker and skipped,
  # leaving the node with NO kubelet eviction thresholds and NO system-reserved
  # headroom — exactly the protection that keeps the kernel OOM killer away from
  # k3s and postgres. Observed on a node re-bootstrapped: marker dated
  # four days earlier, /etc/rancher/k3s/config.yaml.d absent entirely.
  # destroy-cluster.sh now clears the markers too; this is the belt to those
  # braces, and self-heals a node wiped by any other means.
  if marker_exists "memory-protection" \
     && [[ -s /etc/rancher/k3s/config.yaml.d/50-memory-protection.yaml ]] \
     && [[ ! -s /proc/swaps || $(wc -l < /proc/swaps) -le 1 ]]; then
    log "Memory protection already configured and swap off, skipping."
    return 0
  fi
  if marker_exists "memory-protection" && [[ ! -s /etc/rancher/k3s/config.yaml.d/50-memory-protection.yaml ]]; then
    warn "memory-protection marker present but the kubelet drop-in is MISSING (wiped /etc/rancher?) — rewriting."
  fi

  log "Configuring node memory protection (swap off, kubelet eviction)..."

  # 1. Swap off — re-checked every bootstrap run, not just first.
  if [[ $(wc -l < /proc/swaps) -gt 1 ]]; then
    warn "Active swap detected — disabling (k8s nodes must run swap-less; see docs/operations/INFRASTRUCTURE_SIZING.md)."
    swapoff -a || warn "swapoff -a failed — disable swap manually and re-run."
  fi
  if grep -qE '^[^#].*\bswap\b' /etc/fstab 2>/dev/null; then
    sed -i.platform-bak -E 's|^([^#].*\bswap\b.*)$|# disabled by insula bootstrap (k8s nodes run swap-less): \1|' /etc/fstab
    log "  fstab swap entries commented (backup: /etc/fstab.platform-bak)."
  fi

  # 2. kubelet eviction + reservations drop-in (server AND agent read it).
  install -d -m 0755 /etc/rancher/k3s/config.yaml.d
  cat > /etc/rancher/k3s/config.yaml.d/50-memory-protection.yaml <<'EOF'
# Written by bootstrap.sh (configure_memory_protection) and converged on
# existing clusters by host-migration 2026.7.2/0001-node-memory-protection.
# kubelet-arg+ APPENDS to CLI-provided kubelet args.
# eviction-hard replaces the kubelet default map — disk-pressure
# defaults are deliberately restated.
kubelet-arg+:
  - eviction-hard=memory.available<256Mi,nodefs.available<10%,imagefs.available<15%,nodefs.inodesFree<5%
  - system-reserved=cpu=500m,memory=1Gi
EOF

  # 3. Pod capacity. kubelet's default max-pods is 110, which is a Kubernetes
  #    conformance figure rather than a property of this platform: tenant pods
  #    here request ~50m CPU / 64Mi and scale to zero when idle, so a node runs
  #    out of pod slots long before it runs out of anything real. An operator
  #    watching Pod Usage sit at "N / 110" is being shown a limit that has
  #    nothing to do with their hardware.
  #
  #    500 is safe on the IP side BECAUSE of Calico: the IPPool uses
  #    blockSize 26 and hands a node ADDITIONAL /26 blocks on demand, so 500
  #    pods needs ~8 of the /16's 1024 blocks. Under the stock
  #    kube-controller-manager model (one fixed /24 per node) this same change
  #    would have wedged at ~250 pods with opaque IPAM failures — worth knowing
  #    before anyone "simplifies" the CNI.
  #
  #    max-pods is a CEILING, not a reservation: raising it costs nothing on a
  #    small node, where memory and CPU bind first. Hence one value for every
  #    environment rather than an env-gated fork.
  install -d -m 0755 /etc/rancher/k3s/config.yaml.d
  cat > /etc/rancher/k3s/config.yaml.d/55-pod-capacity.yaml <<'EOF'
# Written by bootstrap.sh (configure_memory_protection) and converged on
# existing clusters by host-migration 2026.8.2/0001-node-pod-capacity.
kubelet-arg+:
  - max-pods=500
EOF

  marker_set "memory-protection"
  log "Memory protection configured (swap off, eviction-hard memory.available<256Mi, system-reserved 1Gi)."
  log "Pod capacity: max-pods=500 (kubelet default 110; Calico blockSize 26 supplies the addresses)."
}

# Control-plane resilience under storage stalls.
#
# Kept as a constant so bootstrap.sh and the host-migration stay
# byte-identical — the migration content-compares against exactly this text.
LEADER_ELECTION_DROPIN='# Written by bootstrap.sh (configure_control_plane_resilience) and converged
# on existing clusters by host-migration 2026.9.31/0001-k3s-leader-election.
#
# SERVER-ONLY. `k3s agent` rejects these keys, so this file must never be
# written on a worker.
#
# Defaults are lease 15s / renew-deadline 10s / retry 2s. A storage stall
# longer than the RENEW DEADLINE makes the embedded controller-manager
# conclude it has lost leadership, and losing leadership exits the whole k3s
# process — control plane down, every in-process scheduler with it. On a
# single-server cluster there is no other candidate to fail over to, so the
# exit buys nothing and costs an outage.
#
# 30s renew-deadline survives a stall twice the worst yet observed. The cost
# is HA failover time: a genuinely dead server is taken over after ~45s
# instead of ~15s, which is the right trade for a platform that has never
# needed sub-minute control-plane failover.
#
# NOTE the CCM key is `kube-cloud-controller-manager-arg`, NOT
# `cloud-controller-manager-arg` — k3s silently logs "Unknown flag ... in
# config.yaml, skipping" for the latter and leaves the CCM on 15s. Verify a
# change here against the Lease objects, not the config file:
#   kubectl -n kube-system get lease kube-controller-manager \
#     -o jsonpath="{.spec.leaseDurationSeconds}"
kube-controller-manager-arg+:
  - leader-elect-lease-duration=45s
  - leader-elect-renew-deadline=30s
  - leader-elect-retry-period=5s
kube-scheduler-arg+:
  - leader-elect-lease-duration=45s
  - leader-elect-renew-deadline=30s
  - leader-elect-retry-period=5s
kube-cloud-controller-manager-arg+:
  - leader-elect-lease-duration=45s
  - leader-elect-renew-deadline=30s
  - leader-elect-retry-period=5s
'

configure_control_plane_resilience() {
  # Workers run `k3s agent`, which has none of these flags.
  if [[ "$NODE_ROLE" == "worker" ]]; then
    return 0
  fi

  local dropin=/etc/rancher/k3s/config.yaml.d/60-leader-election.yaml
  install -d -m 0755 /etc/rancher/k3s/config.yaml.d
  printf '%s' "$LEADER_ELECTION_DROPIN" > "$dropin"
  chmod 0644 "$dropin"
  log "Control-plane resilience: leader-election renew-deadline 30s (default 10s)."
}

# Kubelet graceful node shutdown. Kept as a constant so bootstrap.sh and
# host-migration 2026.8.19/0001-graceful-node-shutdown stay byte-identical —
# the migration content-compares against exactly this text.
#
# Ordering, not just duration, is what makes this safe. The groups mirror
# k8s/base/priority-classes.yaml plus Longhorn's own chart value, and a pod
# joins the group with the largest `priority` <= its own:
#
#   0          tenant-default / unclassified  — and, by the <= rule, also
#              platform-tenant-overhead (100) and platform-storage-ops (1000)
#   10000      platform-critical — platform-api, panels, mail, CNPG Postgres
#   1000000000 longhorn-critical — instance-manager + CSI plugin, i.e. the
#              iSCSI data plane every volume above is mounted through. It MUST
#              outlive them, which is exactly what a later group means.
#   2000000000 system-cluster-critical / system-node-critical — CNI, DNS
#
# Total worst case 120s, but kubelet advances as soon as a group's pods are
# gone, so a healthy node is far quicker.
GRACEFUL_SHUTDOWN_INHIBIT_SEC="150"

configure_graceful_shutdown() {
  # Terminate pods and unmount their volumes BEFORE the host powers down.
  #
  # Without this the node reboot sequence is actively unsafe, not merely
  # slow. k3s.service ships `KillMode=process` and orders itself only
  # `After=network-online.target`, so on shutdown systemd stops the k3s
  # process while every container keeps running, then tears down iscsid and
  # the network underneath them. Longhorn's iSCSI sessions cannot log out,
  # the kernel force-offlines the devices, and the filesystem on top is
  # ripped away mid-write. Measured on the production node:
  #
  #   12:18:27 iscsid: session 3 in invalid state for logout. Try again later
  #   12:18:38 sd 4:0:0:1: [sdc] Medium Error / Unrecovered read error
  #   12:18:38 EXT4-fs error (device sdc): comm postgres: Detected aborted journal
  #
  # sdc was the CNPG system-db volume. Postgres WAL replay saved it that
  # time; that is luck, not a design. The stall also cost 3m28s of the
  # ~6m50s reboot outage — systemd waiting out I/O timeouts on mounts
  # nobody unmounted.
  #
  # Three pieces, ALL of which are load-bearing (each was verified to be
  # individually insufficient on the DEV cluster):
  #
  #   1. kubelet KubeletConfiguration drop-in. shutdownGracePeriodByPodPriority
  #      has NO command-line flag — it is config-file-only, so `--kubelet-arg`
  #      (the mechanism 50-memory-protection.yaml uses) cannot express it. k3s
  #      reads /var/lib/rancher/k3s/agent/etc/kubelet.conf.d/*.conf and
  #      merges them over its generated 00-k3s-defaults.conf; k3s rewrites
  #      only its own 00- file, so ours survives restarts and upgrades.
  #
  #      The by-priority form is REQUIRED, not a refinement. The simpler
  #      shutdownGracePeriod/shutdownGracePeriodCriticalPods pair yields two
  #      groups split at 2000000000, which lumps longhorn-critical (1e9) in
  #      with platform-critical (10000) — so Longhorn's instance-manager is
  #      torn down alongside the Postgres pod whose volume it serves. A real
  #      DEV reboot on that config failed with "Failed while waiting for all
  #      the volumes belonging to Pods in this group to unmount ... context
  #      deadline exceeded" on the system-db-1 PVC.
  #
  #   2. logind InhibitDelayMaxSec. kubelet takes a `delay` inhibitor lock
  #      and REFUSES to arm the shutdown manager unless logind's delay is
  #      >= shutdownGracePeriod, failing with
  #        "Failed to start node shutdown manager ... timed out after 5
  #         attempts waiting for logind InhibitDelayMaxSec to update"
  #      kubelet tries to self-heal by writing 99-kubelet.conf, and that
  #      does NOT work: the file it writes is outranked (see below), and it
  #      never restarts logind.
  #
  #      The `zz-` prefix is LOAD-BEARING. systemd merges .conf.d drop-ins
  #      by FILENAME across /etc, /run and /usr/lib — directory priority
  #      only breaks ties between identical names. unattended-upgrades ships
  #      /usr/lib/systemd/logind.conf.d/unattended-upgrades-logind-maxdelay.conf
  #      with InhibitDelayMaxSec=30, and "unattended-..." sorts after any
  #      digit-prefixed name — so a 10- or 99- drop-in silently loses to it
  #      and the effective delay stays 30s. Only a name sorting after "u"
  #      wins. Do not renumber this file.
  #
  #   3. systemd ordering vs iscsid. `After=iscsid.service` makes systemd
  #      stop k3s BEFORE iscsid (units stop in reverse start order), so the
  #      unmounts kubelet triggers still have a live iSCSI transport.
  #
  # Cost: shutdown gains a bounded drain (<= 60s, 40s of it for ordinary
  # pods and 20s reserved for platform-critical ones) and loses the
  # unbounded I/O-timeout stall. Sequence matters on a FRESH install too —
  # this runs in phase 1, before k3s is ever installed, so kubelet's very
  # first start already sees a compliant logind.
  if [[ "$SKIP_HARDENING" == true ]]; then
    log "Skipping graceful node shutdown config (--skip-hardening)."
    return 0
  fi

  log "Configuring graceful node shutdown (kubelet drain before power-off)..."

  # 1. kubelet config drop-in. The directory is normally created by k3s on
  #    first start; creating it early is safe and is what lets a fresh
  #    install arm the shutdown manager on the very first kubelet start.
  install -d -m 0700 /var/lib/rancher/k3s/agent/etc/kubelet.conf.d
  cat > /var/lib/rancher/k3s/agent/etc/kubelet.conf.d/10-graceful-shutdown.conf <<'EOF'
# Written by bootstrap.sh (configure_graceful_shutdown) and converged on
# existing clusters by host-migration 2026.8.19/0001-graceful-node-shutdown.
# These have no kubelet FLAG — KubeletConfiguration-only, which is why this is
# a kubelet.conf.d drop-in and not a --kubelet-arg.
#
# Groups mirror k8s/base/priority-classes.yaml + Longhorn's chart value. A pod
# joins the group with the largest `priority` <= its own, and groups are
# drained in ascending order, so longhorn-critical (the iSCSI data plane)
# OUTLIVES every pod whose volume it has to unmount. Do not collapse this back
# to shutdownGracePeriod/shutdownGracePeriodCriticalPods.
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
shutdownGracePeriodByPodPriority:
  - priority: 0
    shutdownGracePeriodSeconds: 30
  - priority: 10000
    shutdownGracePeriodSeconds: 40
  - priority: 1000000000
    shutdownGracePeriodSeconds: 30
  - priority: 2000000000
    shutdownGracePeriodSeconds: 20
EOF
  chmod 0600 /var/lib/rancher/k3s/agent/etc/kubelet.conf.d/10-graceful-shutdown.conf

  # 2. logind inhibit delay. zz- prefix: see the note above — it MUST sort
  #    after unattended-upgrades-logind-maxdelay.conf.
  install -d -m 0755 /etc/systemd/logind.conf.d
  cat > /etc/systemd/logind.conf.d/zz-insula-graceful-shutdown.conf <<EOF
# Written by bootstrap.sh (configure_graceful_shutdown) and converged on
# existing clusters by host-migration 2026.8.19/0001-graceful-node-shutdown.
# MUST be >= kubelet shutdownGracePeriod or kubelet refuses to arm its node
# shutdown manager. The zz- prefix is load-bearing: systemd merges
# logind.conf.d drop-ins by FILENAME across /etc, /run and /usr/lib, and
# unattended-upgrades ships a drop-in pinning this to 30s that outranks any
# digit-prefixed name. Do not renumber.
[Login]
InhibitDelayMaxSec=${GRACEFUL_SHUTDOWN_INHIBIT_SEC}
EOF

  # 3. Stop k3s before iscsid. Written for both unit names — a node runs one
  #    or the other, and an unused drop-in directory is inert.
  local unit
  for unit in k3s k3s-agent; do
    install -d -m 0755 "/etc/systemd/system/${unit}.service.d"
    cat > "/etc/systemd/system/${unit}.service.d/10-insula-iscsid-order.conf" <<'EOF'
# Written by bootstrap.sh (configure_graceful_shutdown) and converged on
# existing clusters by host-migration 2026.8.19/0001-graceful-node-shutdown.
# Units stop in reverse start order, so ordering k3s AFTER iscsid means k3s
# stops BEFORE it — kubelet's shutdown-time unmounts still have a live iSCSI
# transport. Ordering only: no Requires=, so a node without open-iscsi (no
# Longhorn) is unaffected.
[Unit]
After=iscsid.service
EOF
  done

  systemctl daemon-reload 2>/dev/null || warn "systemctl daemon-reload failed after graceful-shutdown drop-ins."
  # logind reads InhibitDelayMaxSec at start only. Restarting it is the
  # supported way to apply the change; sessions survive via its fd store.
  systemctl restart systemd-logind 2>/dev/null || warn "systemd-logind restart failed — InhibitDelayMaxSec applies on next boot."

  log "Graceful node shutdown configured (ordered drain: tenants 30s → platform 40s → longhorn 30s → system 20s, logind delay ${GRACEFUL_SHUTDOWN_INHIBIT_SEC}s)."
}

# Raise the inotify limits to what host-config-desired declares. The kernel
# default of 128 instances per user runs out on a busy node: each containerd shim
# and most controllers hold one, and a starting crowdsec-agent then dies with
# "could not create fsnotify watcher: ... too many open files". Only ever raises:
# max_user_watches scales with RAM on kernels >= 5.11 and may already be higher.
# Existing clusters get the same file from host-migration 2026.11.3/0003.
configure_inotify_limits() {
  local cur_i cur_w i w
  cur_i="$(tr -d '[:space:]' < /proc/sys/fs/inotify/max_user_instances 2>/dev/null || echo 0)"
  cur_w="$(tr -d '[:space:]' < /proc/sys/fs/inotify/max_user_watches 2>/dev/null || echo 0)"
  [[ "$cur_i" =~ ^[0-9]+$ ]] || cur_i=0
  [[ "$cur_w" =~ ^[0-9]+$ ]] || cur_w=0
  i=$(( cur_i > 8192 ? cur_i : 8192 ))
  w=$(( cur_w > 524288 ? cur_w : 524288 ))
  install -d -m 0755 /etc/sysctl.d
  cat > /etc/sysctl.d/99-platform-inotify.conf <<EOF
# Managed by the platform (host-migration 2026.11.3/0003; bootstrap.sh
# configure_inotify_limits on fresh installs). The values host-config-desired
# declares, or the kernel's own when it already held more. Edit to override.
fs.inotify.max_user_instances = ${i}
fs.inotify.max_user_watches = ${w}
EOF
  sysctl -q -p /etc/sysctl.d/99-platform-inotify.conf >/dev/null 2>&1 \
    || warn "sysctl could not apply /etc/sysctl.d/99-platform-inotify.conf; check 'sysctl -p' on it."
  log "inotify limits: max_user_instances=${i}, max_user_watches=${w}."
}

configure_node_net_tuning() {
  # Raise the kernel UDP receive limits so VXLAN, WireGuard, and any
  # tenant UDP workload don't hit rcvbuf overflow under gigabit bursts.
  #
  # Symptom this prevents: UDP @1 Gbps
  # ingress dropped 15% packets even though the host was idle. Root
  # cause was rmem_max=212992 (kernel default ≈ 256 KB) clamping
  # iperf3 / Calico VXLAN / NetBird socket buffers far below the BDP.
  # Other staging hosts had rmem_max=16M from the cloud image;
  # staging1 didn't — classic config drift. Codifying it here keeps
  # every node consistent regardless of image variant.
  #
  # Values:
  #   rmem_max = 16 MB     — ceiling for setsockopt(SO_RCVBUF). Sized
  #                          for 10 Gbps cross-DC with autotuning.
  #   rmem_default = 4 MB  — default UDP socket buffer (TCP uses its
  #                          own tcp_rmem autotuning, unaffected).
  #   wmem_* mirrors rmem_* for symmetry.
  #   netdev_max_backlog = 10000 — per-CPU RX queue before the kernel
  #                          drops under softirq saturation. Default
  #                          1000 is too tight at gigabit+.
  #
  # Memory cost is bounded: ~50 MB per host worst case on a 4-CPU VM.
  # No effect on TCP (TCP autotuning is governed by net.ipv4.tcp_*).
  if [[ "$SKIP_HARDENING" == true ]]; then
    log "Skipping node net-tuning (--skip-hardening)."
    return 0
  fi
  # ── UDP rcvbuf / netdev backlog (marker: node-net-tuning) ──
  if marker_exists "node-net-tuning"; then
    log "Node net-tuning already configured, skipping."
  else
    log "Configuring node net-tuning (UDP rcvbuf / netdev backlog)..."

    install -d -m 0755 /etc/sysctl.d
    cat > /etc/sysctl.d/99-cluster-net-tune.conf <<'EOF'
# Cluster network tuning — prevents UDP rcvbuf overflow under bursts.
# Set by bootstrap.sh (configure_node_net_tuning). See that function
# for the why; override by editing this file if a host genuinely
# needs different limits.
net.core.rmem_max = 16777216
net.core.rmem_default = 4194304
net.core.wmem_max = 16777216
net.core.wmem_default = 4194304
net.core.netdev_max_backlog = 10000
EOF
    sysctl --system >/dev/null 2>&1 || warn "sysctl --system reported errors after net-tuning; check 'sysctl --system'."

    marker_set "node-net-tuning"
    log "Node net-tuning configured (rmem_max=16M, rmem_default=4M, backlog=10000)."
  fi

  # ── IPv6 forwarding (dual-stack only) ────────────────────────────────────
  # Pod v6 packets are routed by the host, and Linux drops forwarded IPv6
  # unless this is on — every distro we support ships it OFF by default. Also
  # keep accept_ra=2 so a node that gets its default route from a Router
  # Advertisement (Hetzner, most clouds) does not lose it the moment
  # forwarding is enabled: with forwarding=1 the kernel ignores RAs at
  # accept_ra=1, silently blackholing the node's own v6 egress.
  #
  # Written under --dual-stack only. A single-stack node's sysctls are
  # untouched, so this cannot regress an IPv4-only install.
  if [[ "$DUAL_STACK" == true ]]; then
    install -d -m 0755 /etc/sysctl.d
    cat > /etc/sysctl.d/99-platform-ipv6-forwarding.conf <<'EOF'
# IPv6 dual-stack — set by bootstrap.sh --dual-stack.
# forwarding: required for pod v6 traffic to be routed by this host.
# accept_ra=2: keep honouring Router Advertisements WITH forwarding on,
# otherwise the node loses its own IPv6 default route.
net.ipv6.conf.all.forwarding = 1
net.ipv6.conf.all.accept_ra = 2
net.ipv6.conf.default.accept_ra = 2
EOF
    sysctl --system >/dev/null 2>&1 || warn "sysctl --system reported errors after enabling IPv6 forwarding; check 'sysctl --system'."
    log "IPv6 forwarding enabled (dual-stack)."
  fi

  # ── TCP BBR congestion control + fq qdisc (marker: node-net-tuning-bbr) ──
  # Separate marker from the UDP block above on purpose: nodes bootstrapped
  # before BBR shipped already hold the node-net-tuning marker, so the only
  # way they pick BBR up on a re-run is an independently-gated step. (The
  # buffer half of this tuning landed earlier; the congestion-control half
  # did not — this closes that gap.)
  configure_tcp_bbr
}

configure_tcp_bbr() {
  # CUBIC (the Linux default) ramps slowly on high-RTT links and backs off
  # hard on a single loss, capping single-stream WAN throughput well below
  # the available bandwidth. BBR is dramatically better for sustained
  # transfers — file-manager uploads, backups, and Longhorn replica sync
  # between nodes. Requires net.core.default_qdisc=fq for pacing.
  #
  #   net.ipv4.tcp_rmem/tcp_wmem    — TCP autotune ranges up to the 16 MiB
  #                                   ceiling already set in 99-cluster-net-tune
  #   net.ipv4.tcp_congestion_control = bbr  (falls back to cubic if the
  #                                   kernel lacks BBR, so sysctl never errors)
  #   net.core.default_qdisc = fq   — BBR's required pacing qdisc
  if marker_exists "node-net-tuning-bbr"; then
    log "TCP BBR tuning already configured, skipping."
    return 0
  fi
  log "Configuring TCP BBR congestion control + fq qdisc..."

  # tcp_bbr ships as a module on Debian/Ubuntu/RHEL; load it FIRST so it shows
  # up in tcp_available_congestion_control below. No-op if built-in (newer
  # kernels) or already loaded.
  if ! lsmod 2>/dev/null | grep -q '^tcp_bbr '; then
    modprobe tcp_bbr 2>/dev/null || warn "modprobe tcp_bbr failed — kernel may lack BBR; falling back to cubic."
  fi

  # Only enable bbr if the running kernel actually offers it (the modprobe
  # above makes it appear when available); otherwise keep cubic so
  # `sysctl --system` doesn't error and abort the bootstrap.
  local cc="bbr"
  if ! grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null; then
    warn "BBR unavailable in this kernel — keeping cubic, not persisting tcp_bbr."
    cc="cubic"
  fi

  # Persist the module load across reboots — but ONLY when bbr is usable, so a
  # no-BBR kernel isn't asked to load a missing module on every boot.
  if [[ "$cc" == "bbr" ]]; then
    install -d -m 0755 /etc/modules-load.d
    cat > /etc/modules-load.d/platform-bbr.conf <<'EOF'
# Loaded by bootstrap.sh (configure_tcp_bbr) — required for
# net.ipv4.tcp_congestion_control=bbr in /etc/sysctl.d/99-platform-bbr.conf
tcp_bbr
EOF
  fi

  install -d -m 0755 /etc/sysctl.d
  cat > /etc/sysctl.d/99-platform-bbr.conf <<EOF
# Managed by bootstrap.sh (configure_tcp_bbr).
# Lifts the single-stream WAN throughput cap CUBIC + default buffers impose
# on high-RTT links. Pairs with the core buffer ceilings in
# 99-cluster-net-tune.conf. Edit to override per host.
net.ipv4.tcp_rmem = 4096 87380 16777216
net.ipv4.tcp_wmem = 4096 65536 16777216
net.ipv4.tcp_congestion_control = ${cc}
net.core.default_qdisc = fq
EOF
  sysctl --system >/dev/null 2>&1 || warn "sysctl --system reported errors after BBR tuning; check 'sysctl --system'."

  marker_set "node-net-tuning-bbr"
  log "TCP BBR tuning configured (cc=${cc}, qdisc=fq, tcp_rmem/wmem ceil=16M)."
}

install_packages() {
  log "Installing base packages (family=${OS_FAMILY})..."
  case "$OS_FAMILY" in
    debian) install_packages_apt ;;
    rhel)   install_packages_dnf ;;
    *) error "install_packages: unknown OS_FAMILY='${OS_FAMILY}' — check_os should have set this." ;;
  esac
  install_yq
  log "Base packages installed."
}

# yq (mikefarah, Go binary) — NOT the python 'yq' in distro repos, which
# has incompatible syntax. Used by bundle_bootstrap_secrets to strip
# server-side fields from Secret YAML and parse the audit-allowlist
# ConfigMap. Without it the secrets bundle previously SIGPIPE'd the
# bootstrap (rc=141) and left no offline bundle. Idempotent, multi-arch,
# non-fatal (the bundle falls back to raw kubectl YAML if absent).
install_yq() {
  if command -v yq >/dev/null 2>&1 && yq --version 2>/dev/null | grep -qiE 'mikefarah|version v?[0-9]'; then
    return 0
  fi
  local arch yq_arch
  arch=$(uname -m)
  case "$arch" in
    x86_64|amd64)  yq_arch=amd64 ;;
    aarch64|arm64) yq_arch=arm64 ;;
    *) warn "yq: unsupported arch '${arch}' — secrets bundle will fall back to raw kubectl YAML."; return 0 ;;
  esac
  # Pinned, and checked against the SHA-256 the release's `checksums` file
  # publishes: yq runs as root over the cluster's Secrets, so a swapped
  # download is refused like age's and rclone's. Bump the version and both
  # checksums together.
  local yq_ver="v4.55.1" yq_sha
  case "$yq_arch" in
    amd64) yq_sha="6e92be74575f4a03255b0aff9f7fcba37071a26c955387d4f62ca21ed4e190e9" ;;
    arm64) yq_sha="69d0349df0e6b6bcedc7261d4672c09169505fbbbce277e4a20dcec8ee7580e9" ;;
  esac
  local url="https://github.com/mikefarah/yq/releases/download/${yq_ver}/yq_linux_${yq_arch}"
  local tmp
  tmp="$(mktemp)"
  if ! curl --retry 3 --retry-delay 2 --retry-connrefused -fsSL "$url" -o "$tmp" 2>/dev/null; then
    rm -f "$tmp"
    warn "yq download failed (${url}) — secrets bundle will fall back to raw kubectl YAML."
    return 0
  fi
  if ! echo "${yq_sha}  ${tmp}" | sha256sum -c - >/dev/null 2>&1; then
    rm -f "$tmp"
    warn "yq ${yq_ver} download does not match its pinned SHA-256 — not installing it; secrets bundle will fall back to raw kubectl YAML."
    return 0
  fi
  install -m 0755 "$tmp" /usr/local/bin/yq
  rm -f "$tmp"
  log "yq ${yq_ver} (mikefarah, ${yq_arch}) installed to /usr/local/bin/yq."
}

# Package rationale (shared across families):
#   xfsprogs / e2fsprogs: Longhorn formats/repairs tenant volumes; the
#     longhorn-tenant StorageClass uses xfs (k8s/base/longhorn/
#     storageclasses.yaml) and the storage-lifecycle fsck endpoint runs
#     xfs_repair / e2fsck on the host via a privileged Pod.
#   wireguard-tools: Calico-managed WireGuard pod encryption (UDP/51821)
#     needs the kernel module + userland; sysadmin-side meshes also use
#     wg/wg-quick. Bootstrap does NOT install NetBird/Tailscale clients —
#     sysadmin brings the mesh up first.
#   age: backup encryption / operator-key management.

install_packages_apt() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  # software-properties-common deliberately omitted — not in Debian 13
  # trixie repos and we don't use add-apt-repository anywhere.
  # gettext-base provides envsubst — required by apply_platform_manifests
  # to substitute ${DOMAIN} (and any future placeholders) into the
  # rendered staging overlay before kubectl apply.
  # tar is needed by Helm's get-helm-3 installer (extracts the binary
  # archive). Debian/Ubuntu cloud images include it by default; RHEL
  # minimal images do not — caught on Rocky 10.1 fresh install
  # ("Could not find tar. It is required to extract the
  # helm binary archive."). Pin it explicitly on both families so
  # the helm install step never depends on a base-image quirk.
  apt-get install -y -qq \
    curl wget gnupg2 ca-certificates openssl \
    nftables iptables fail2ban unattended-upgrades jq unzip tar git open-iscsi nfs-common \
    xfsprogs e2fsprogs \
    wireguard-tools \
    gettext-base \
    dnsutils \
    python3 \
    age \
    tmux \
    rclone \
    logrotate \
    >/dev/null 2>&1
  # iptables: NOT for us — k3s bundles its own and the platform firewall is
  # nftables. It is here because OTHER host software probes for an `iptables`
  # binary and silently changes behaviour when it is missing. NetBird does
  # exactly that:
  #
  #   WARN client/firewall/nftables/router_linux.go:1096: Will use nftables to
  #   manipulate the filter table because iptables is not available
  #
  # It then writes NATIVE nft rules (iifname "wt0" accept, …) into `table ip
  # filter` — the table Calico drives through iptables-nft. Felix's
  # iptables-nft-save cannot parse them and fails its dataplane resync with
  # "iptables-save failed because there are incompatible nft rules in the
  # table", so calico-node never leaves 0/1 Ready and NetworkPolicy stops being
  # programmed. Tenant isolation depends on that policy, so this is a security
  # regression, not a cosmetic one. Diagnosed on a fresh single-node install
  # .
  #
  # Installing the binary makes NetBird pick its iptables backend, whose rules
  # are iptables-nft-compatible and which Felix can therefore read.
  #
  # python3: used throughout bootstrap — `ipaddress`-based validation of
  # --allow-source / --pre-enroll-peer / --cluster-network-cidr, node-IP pinning,
  # and the admin/backup JSON request bodies. Declared here AND auto-ensured early
  # by ensure_python3 (the arg validators run BEFORE this install on a minimal
  # image). In every Debian/Ubuntu base repo.
  # tmux: required by the admin node-terminal feature (ADR-041) for
  # cross-reconnect shell continuity. Without it, each page reload
  # spawns a fresh PTY and bash history / running commands are lost.
  # Tiny package (~600KB), in every Debian/Ubuntu base repo.
  # rclone: the DR restore scripts (restore-{etcd,mail,postgres}-from-shim.sh,
  # and `platform-ops dr restore-component`) run rclone ON THE HOST against the
  # backup-rclone-shim S3 endpoint to pull a snapshot before the local restore.
  # The backup UPLOAD path uses a pod (rclone image), but a host restore can't —
  # the etcd restore (k3s server --cluster-reset) is a local host op. In every
  # Debian/Ubuntu repo.
}

install_packages_dnf() {
  # AL2023 ships fail2ban / age / wireguard-tools in its core repos and
  # has no EPEL / no CRB / no PowerTools — enabling them fails. Branch
  # so the RHEL-9-family path stays unchanged.
  if [[ "$OS_VARIANT" != "amzn2023" ]]; then
    # EPEL provides fail2ban, age, and (on RHEL/CentOS-Stream)
    # wireguard-tools when CRB isn't enabled. Rocky/Alma 9 ship
    # wireguard-tools in the AppStream repo directly, but enabling
    # CRB + EPEL on every RHEL-9 variant is the smallest common
    # code path.
    dnf install -y -q epel-release >/dev/null 2>&1 || \
      error "Failed to install epel-release. RHEL-9-family clusters need EPEL for fail2ban + age."

    # CodeReady Builder (RHEL) / PowerTools / CRB (Rocky/Alma) —
    # name varies by release. Try both; ignore failure (some EPEL
    # packages don't need it).
    dnf config-manager --enable crb >/dev/null 2>&1 \
      || dnf config-manager --enable powertools >/dev/null 2>&1 \
      || true
  fi

  # RHEL-9 minimal images ship 'curl-minimal' (provides the curl binary)
  # which conflicts with the full 'curl' package; --allowerasing lets dnf
  # transparently swap if a transitive dep pulls full curl in. Omitting
  # 'curl' from the explicit list avoids the conflict on a fresh box.
  # gettext for envsubst (Debian splits envsubst into gettext-base; RHEL
  # ships it inside the main gettext package).
  #
  # `age` is omitted here and installed separately by install_age_if_missing
  # because it's not packaged on AL2023 (no EPEL) — install_age_if_missing
  # falls back to the upstream static binary when the package isn't
  # available, which is also a safe no-op when dnf provides age.
  dnf install -y -q --allowerasing \
    wget gnupg2 ca-certificates openssl \
    nftables iptables fail2ban dnf-automatic jq unzip tar git iscsi-initiator-utils nfs-utils \
    xfsprogs e2fsprogs \
    wireguard-tools \
    gettext \
    bind-utils \
    python3 \
    tmux \
    logrotate \
    >/dev/null 2>&1
  # logrotate: reaps the Traefik access log (configure_traefik_access_log_rotation);
  # minimal cloud images ship without it, and the rotation unit then fails hourly.
  # python3: same broad use as the apt path (CIDR/IP validation, node-IP pin,
  # admin/backup JSON bodies). RHEL-9 family + AL2023 ship it in baseos.
  # tmux: required by the admin node-terminal feature (ADR-041) for
  # cross-reconnect shell continuity. In RHEL-9-family base repos.

  # kube-proxy and Calico Felix program iptables rules using the legacy xtables
  # 'conntrack' match (`iptables -m conntrack`); its kernel module xt_conntrack
  # ships in kernel-modules-extra. CentOS Stream 10 does NOT install that package
  # by default (el9 does), so on el10 kube-proxy's Sync fails with "Extension
  # conntrack revision 0 not supported, missing kernel module" → it programs zero
  # KUBE-SVC rules → the API service ClusterIP (10.43.0.1:443) is unreachable →
  # a joining node's calico install-cni can't mint its ServiceAccount token and
  # the node never goes Ready. Install
  # the running-kernel package and load the module BEFORE k3s starts (Phase 2).
  # Harmless no-op where already present (el9). Best-effort so a variant without
  # the exact package (e.g. amzn2023, handled separately) never aborts bootstrap.
  if [[ "$OS_VARIANT" != "amzn2023" ]]; then
    dnf install -y -q "kernel-modules-extra-$(uname -r)" >/dev/null 2>&1 \
      || dnf install -y -q kernel-modules-extra >/dev/null 2>&1 \
      || warn "kernel-modules-extra unavailable — kube-proxy may fail to program service rules (missing xt_conntrack) on this RHEL-family node."
    modprobe xt_conntrack 2>/dev/null \
      || warn "modprobe xt_conntrack failed — kube-proxy/Calico service routing may not converge on this node."
    # Persist so it reloads on reboot, before k3s's kube-proxy needs it.
    install -d -m 0755 /etc/modules-load.d
    printf 'xt_conntrack\n' > /etc/modules-load.d/platform-netfilter.conf
  fi

  if [[ "$OS_VARIANT" != "amzn2023" ]]; then
    # On RHEL/Rocky/Alma/CentOS-Stream, EPEL provides age + rclone; install
    # them via dnf so we get distro-managed updates. amzn2023 (no EPEL) takes
    # the static-binary fallback paths below.
    dnf install -y -q age >/dev/null 2>&1 || true
    dnf install -y -q rclone >/dev/null 2>&1 || true
  fi
  install_age_if_missing
  install_rclone_if_missing
}

# Install age from the upstream GitHub release tarball if the system
# package isn't available. Used by AL2023 (no EPEL) and as a defensive
# fallback for any RHEL variant where the EPEL `age` install slipped
# through. age is required by the Tier-1 secrets bundle; the script
# errors out at bundle time without it.
install_age_if_missing() {
  if command -v age >/dev/null 2>&1 && command -v age-keygen >/dev/null 2>&1; then
    return 0
  fi
  local arch="amd64"
  case "$(uname -m)" in
    x86_64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) error "install_age_if_missing: unsupported arch '$(uname -m)'" ;;
  esac
  local age_ver="v1.3.2"
  # SHA-256 of the release tarballs (GitHub's asset digests), so a swapped
  # download is refused like rclone's below — age encrypts the Tier-1 bundle.
  local age_sha
  case "$arch" in
    amd64) age_sha="cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10" ;;
    arm64) age_sha="6b8dc4333c53a5a57c9e5834e3a48f92605d7154014cd07269ff3327db5d37f4" ;;
  esac
  local url="https://github.com/FiloSottile/age/releases/download/${age_ver}/age-${age_ver}-linux-${arch}.tar.gz"
  log "  age package not available — installing static binary ${age_ver}/${arch} from upstream..."
  local tmpdir
  tmpdir="$(mktemp -d)"
  if ! curl --retry 3 --retry-delay 2 --retry-connrefused -fsSL "$url" -o "${tmpdir}/age.tar.gz" 2>/dev/null; then
    rm -rf "$tmpdir"
    error "Failed to download age from ${url}. Check outbound HTTPS connectivity to github.com."
  fi
  if ! echo "${age_sha}  ${tmpdir}/age.tar.gz" | sha256sum -c - >/dev/null 2>&1; then
    rm -rf "$tmpdir"
    error "age ${age_ver} download does not match its pinned SHA-256 — refusing to install it."
  fi
  tar -xzf "${tmpdir}/age.tar.gz" -C "$tmpdir"
  install -m 0755 "${tmpdir}/age/age"        /usr/local/bin/age
  install -m 0755 "${tmpdir}/age/age-keygen" /usr/local/bin/age-keygen
  rm -rf "$tmpdir"
}

# Install rclone from the upstream GitHub release zip if the system package
# isn't available. Used by AL2023 (no EPEL) and as a defensive fallback for any
# RHEL variant where the EPEL `rclone` install slipped through. rclone is
# required by the DR restore scripts (restore-*-from-shim.sh / `platform-ops dr
# restore-component`), which run rclone on the host to pull a snapshot from the
# shim before the local restore. Mirrors install_age_if_missing's trust model
# (pinned version, HTTPS to github.com); the binary lands in /usr/local/bin so
# a later distro `rclone` package never collides with it.
install_rclone_if_missing() {
  if command -v rclone >/dev/null 2>&1; then
    return 0
  fi
  local arch="amd64"
  case "$(uname -m)" in
    x86_64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) error "install_rclone_if_missing: unsupported arch '$(uname -m)'" ;;
  esac
  # Pinned to the same line the backup-rclone-shim DaemonSet runs
  # (rclone/rclone:1.76.1) so host-side restore and pod-side upload speak an
  # identical rclone. Bump both together, with the checksums from the
  # release's SHA256SUMS.
  local rclone_ver="v1.76.1"
  local rclone_sha
  case "$arch" in
    amd64) rclone_sha="76e009a1d5d9325eeec3f9e0f6140c48f7b06a8cc66cec4d8ce8f1024ffa6c31" ;;
    arm64) rclone_sha="3eef4b7ed3f71f9d8c37ab63939caafb35f61441819bb91c53b4ce5c1181c698" ;;
  esac
  local base="rclone-${rclone_ver}-linux-${arch}"
  local url="https://github.com/rclone/rclone/releases/download/${rclone_ver}/${base}.zip"
  log "  rclone package not available — installing static binary ${rclone_ver}/${arch} from upstream..."
  local tmpdir
  tmpdir="$(mktemp -d)"
  if ! curl --retry 3 --retry-delay 2 --retry-connrefused -fsSL "$url" -o "${tmpdir}/rclone.zip" 2>/dev/null; then
    rm -rf "$tmpdir"
    error "Failed to download rclone from ${url}. Check outbound HTTPS connectivity to github.com."
  fi
  if ! echo "${rclone_sha}  ${tmpdir}/rclone.zip" | sha256sum -c - >/dev/null 2>&1; then
    rm -rf "$tmpdir"
    error "rclone ${rclone_ver} download does not match its pinned SHA-256 — refusing to install it."
  fi
  # unzip is installed by install_packages_{apt,dnf} earlier in the run.
  unzip -q "${tmpdir}/rclone.zip" -d "$tmpdir"
  install -m 0755 "${tmpdir}/${base}/rclone" /usr/local/bin/rclone
  rm -rf "$tmpdir"
}

configure_firewall() {
  if [[ "$SKIP_HARDENING" == true ]]; then
    log "Skipping firewall (--skip-hardening)."
    return 0
  fi

  log "Configuring nftables firewall..."

  # Stop + mask any firewall daemon that would compete with our
  # /etc/nftables.conf. These run on default OS images and silently
  # write rules into different nft tables (firewalld → `inet firewalld`,
  # ufw → `inet ufw`), which interferes with how the runtime-firewall
  # reconciler reads/writes our `inet filter` table — and breaks the
  # tenant_ports_{tcp,udp} accept rules. Mask so a `dnf upgrade` doesn't
  # silently re-enable them on the next reboot.
  #
  #   firewalld  — RHEL 9 / Rocky 9 / Alma 9 / CentOS Stream 9/10 (default)
  #   ufw        — Ubuntu user installs (not enabled by default but common)
  #   nftables.service is OUR managed unit; nothing to disable there.
  for unit in firewalld.service ufw.service; do
    if systemctl list-unit-files "$unit" 2>/dev/null | grep -q "^${unit}"; then
      systemctl is-active --quiet "$unit" 2>/dev/null \
        && systemctl stop "$unit" 2>/dev/null \
        && log "  stopped competing firewall unit: $unit"
      systemctl is-enabled --quiet "$unit" 2>/dev/null \
        && systemctl mask "$unit" 2>/dev/null \
        && log "  masked competing firewall unit: $unit"
    fi
  done

  # ─── Auto-detect mesh interface for k3s --node-ip pinning ────────────
  # The detected CIDR populates CLUSTER_NETWORK_CIDR{,_V6} (used later
  # by install_k3s_{server,worker}'s --node-ip arg) AND is mirrored
  # into ALLOW_SOURCE_LIST_V{4,6} so the host firewall trusts mesh
  # peers from day one. Skipped when the operator passed --cluster-
  # network-cidr explicitly (parse_args already merged that into
  # ALLOW_SOURCE_LIST_V*).
  # Route auto-detected CIDRs through parse_allow_source_arg for the
  # same regex + python ipaddress validation the explicit --allow-source
  # path uses. Auto-detected values come from `ip route show` parsing
  # (low risk) but a future kernel/route-table change could surface
  # unexpected formats; the validator is the single source of truth.
  if [[ -z "$CLUSTER_NETWORK_CIDR" ]]; then
    if detected=$(detect_mesh_v4_cidr 2>/dev/null); then
      CLUSTER_NETWORK_CIDR="$detected"
      parse_allow_source_arg "$detected"
      log "Auto-detected mesh interface; --cluster-network-cidr=${CLUSTER_NETWORK_CIDR} (mirrored into allow-source)"
      if [[ -z "$CLUSTER_NETWORK_CIDR_V6" ]]; then
        CLUSTER_NETWORK_CIDR_V6=$(detect_mesh_v6_cidr 2>/dev/null || true)
        if [[ -n "$CLUSTER_NETWORK_CIDR_V6" ]]; then
          parse_allow_source_arg "$CLUSTER_NETWORK_CIDR_V6"
          log "  + auto-detected v6: --cluster-network-cidr-v6=${CLUSTER_NETWORK_CIDR_V6} (mirrored)"
        fi
      fi
    fi
  fi

  log "Firewall: always-on set mode (cluster_peers + trusted_ranges)"
  log "  trust seed: v4=${#ALLOW_SOURCE_LIST_V4[@]} v6=${#ALLOW_SOURCE_LIST_V6[@]} entries"

  # ─── cluster_allow rules ──────────────────────────────────────────────
  # Two scopes, both gated by nft sets the reconciler converges:
  #   cluster_peers_v{4,6}   — control-plane ports for kube-cluster peers
  #     (kube-API node InternalIPs).
  #   trusted_ranges_v{4,6}  — full TCP/UDP for operator-blessed sources
  #     (workstation IPs, private LANs, partner systems). Day-2 managed
  #     via Settings → Cluster Networking; bootstrap seeds from
  #     --allow-source.
  local cluster_allow="    # Cluster peers (control-plane ports only) — converged from kube-API
    # by firewall-reconciler. Helpers /usr/local/bin/peer-firewall-
    # {add,remove} are break-glass for the bootstrap-time window.
    ip  saddr @cluster_peers_v4 tcp dport { 6443, 8443, 10250, 5473, 2379-2380 } accept
    ip6 saddr @cluster_peers_v6 tcp dport { 6443, 8443, 10250, 5473, 2379-2380 } accept

    # Trusted ranges (full TCP/UDP) — converged from ClusterTrustedRange
    # CRDs by firewall-reconciler. Bootstrap-time entries from
    # --allow-source flag are seeded directly into the nft set.
    ip  saddr @trusted_ranges_v4 ip protocol tcp accept
    ip  saddr @trusted_ranges_v4 ip protocol udp accept
    ip6 saddr @trusted_ranges_v6 meta l4proto tcp accept
    ip6 saddr @trusted_ranges_v6 meta l4proto udp accept"

  # ─── Calico WireGuard scoping (default: public) ───────────────────────
  local calico_wg_rule="    # Calico WireGuard (UDP/51821) — public-key auth makes exposure safe.
    # Calico's WG endpoint is the underlay (eth0) IP, so scoping to a
    # mesh CIDR would block legitimate handshakes. Override with
    # --calico-wg-public=false on real-VLAN deployments only.
    udp dport 51821 accept"
  if [[ "$CALICO_WG_PUBLIC" == "false" ]]; then
    calico_wg_rule="    # Calico WireGuard (UDP/51821) — scoped to trusted_ranges (real-VLAN opt-in).
    ip  saddr @trusted_ranges_v4 udp dport 51821 accept
    ip6 saddr @trusted_ranges_v6 udp dport 51821 accept"
  fi
  # Calico WireGuard for IPv6 pod traffic (UDP/51822), dual-stack only — same
  # exposure as 51821. Without it Calico carries IPv6 pod traffic between nodes as
  # plain VXLAN over the nodes' IPv6 addresses (UDP/4789), which nothing here
  # accepts: every cross-node IPv6 pod connection was silently dropped. Empty on
  # single-stack, keeping that ruleset byte-identical.
  if [[ "$DUAL_STACK" == true ]]; then
    if [[ "$CALICO_WG_PUBLIC" == "false" ]]; then
      calico_wg_rule="${calico_wg_rule}
    ip6 saddr @trusted_ranges_v6 udp dport 51822 accept   # Calico WireGuard, IPv6"
    else
      calico_wg_rule="${calico_wg_rule}
    udp dport 51822 accept   # Calico WireGuard, IPv6"
    fi
  fi

  # ─── SSH rule rendering ───────────────────────────────────────────────
  # Pod-CIDR control-plane exemption, IPv6 half. Empty on single-stack so the
  # v4-only ruleset stays BYTE-IDENTICAL (scripts/.firewall-shape.sha256 and
  # test-bootstrap-dual-stack.sh both assert that).
  local pod_cidr_v6_rule="" pod_cidr_dns_v6_rule="" pod_cidr_forward_v6_rule=""
  if [[ "$DUAL_STACK" == true ]]; then
    pod_cidr_forward_v6_rule="
    ip6 saddr ${POD_CIDR_V6} accept"
    pod_cidr_v6_rule="
    # Same exemption for the IPv6 pod CIDR on dual-stack clusters — the table
    # is family \`inet\`, so the \`ip saddr\` rule above matches IPv4 ONLY.
    ip6 saddr ${POD_CIDR_V6} tcp dport { 6443, 8443, 10250, 5473, 2379-2380 } accept"
    pod_cidr_dns_v6_rule="
    ip6 saddr ${POD_CIDR_V6} udp dport 53 accept
    ip6 saddr ${POD_CIDR_V6} tcp dport 53 accept"
  fi

  # Default: public :22 (legacy behaviour, assumes external gating).
  # --ssh-via-mesh <iface>: scoped to that interface + trusted_ranges.
  local ssh_rule="    tcp dport 22 accept      # SSH (public — set --ssh-via-mesh to scope)"
  local ssh_via_mesh_persist="false"
  if [[ -n "$SSH_VIA_MESH_IFACE" ]]; then
    ssh_rule="    # SSH (:22) scoped to mesh interface + trusted_ranges.
    # --ssh-via-mesh ${SSH_VIA_MESH_IFACE} was specified at bootstrap.
    iif \"${SSH_VIA_MESH_IFACE}\" tcp dport 22 accept
    ip  saddr @trusted_ranges_v4 tcp dport 22 accept
    ip6 saddr @trusted_ranges_v6 tcp dport 22 accept"
    ssh_via_mesh_persist="true"
    if ! ip link show "${SSH_VIA_MESH_IFACE}" >/dev/null 2>&1; then
      warn "Interface '${SSH_VIA_MESH_IFACE}' does NOT exist on this host. SSH may be locked out — make sure you have console / KVM / cloud-rescue access before continuing. Sleeping 10s; Ctrl-C to abort."
      sleep 10
    fi
  fi

  # ─── nft set declarations ─────────────────────────────────────────────
  # All four firewall sets are always declared. Empty sets are valid;
  # rules referencing an empty set are no-ops, so single-node clusters
  # and freshly-bootstrapped first servers work without special-casing.
  #
  #   cluster_peers_v{4,6}   — converged by firewall-reconciler from
  #     kube-API node InternalIPs.
  #   trusted_ranges_v{4,6}  — converged by firewall-reconciler from
  #     ClusterTrustedRange CRDs; bootstrap also seeds from --allow-source.
  #   tenant_ports_{tcp,udp} — runtime-managed by worker-firewall-
  #     reconciler from Pod hostPort + platform.io/firewall-{tcp,udp}-
  #     ports annotations. See docs/operations/CLUSTER_NETWORK.md.
  local set_decls="  set tenant_ports_tcp {
    type inet_service
    flags interval
  }
  set tenant_ports_udp {
    type inet_service
    flags interval
  }
  set cluster_peers_v4 {
    type ipv4_addr
    flags interval
  }
  set cluster_peers_v6 {
    type ipv6_addr
    flags interval
  }
  set trusted_ranges_v4 {
    type ipv4_addr
    flags interval
  }
  set trusted_ranges_v6 {
    type ipv6_addr
    flags interval
  }
  # F1 — L4 CrowdSec blocklist (populated by firewall-reconciler's third
  # loop when security.crowdsec.l4_enabled platform_setting is on; stays
  # empty otherwise). 'flags timeout' enables kernel-side per-element
  # auto-expiry — belt-and-suspenders alongside the reconciler diff so a
  # reconciler outage doesn't leave bans stuck past their CrowdSec TTL.
  set crowdsec_blocklist_v4 {
    type ipv4_addr
    flags interval,timeout
  }
  set crowdsec_blocklist_v6 {
    type ipv6_addr
    flags interval,timeout
  }
  # Operator blacklist (ClusterFirewallBlacklist CRs → firewall-reconciler).
  # Permanent — no timeout. Self-protect belt (reconciler + platform-api)
  # refuses entries overlapping node IPs / peers / trusted ranges.
  set blacklist_v4 {
    type ipv4_addr
    flags interval
  }
  set blacklist_v6 {
    type ipv6_addr
    flags interval
  }
"

  cat > /etc/nftables.conf <<NFT
#!/usr/sbin/nft -f

flush ruleset

table inet filter {
${set_decls}
  # IPv6 fragment guard (CVE-2026-139281). Conntrack reassembles IPv6 fragments
  # at prerouting priority -400 and, on unfixed kernels, kept the offset of the
  # header in front of the Fragment header in one byte. An extension-header
  # chain that pushes it past byte 255 wraps it, and conntrack then tracks a
  # different port from the one the packet is delivered to, so an "established"
  # flow can carry it to a port this firewall keeps closed. A fragment whose
  # Fragment header comes first, as in nearly all real traffic, never takes
  # that path. This chain runs before reassembly and drops the rest: fragments
  # with any extension header (Hop-by-Hop, Destination Options, Routing) in
  # front of the Fragment header. Drops are counted here, not logged. Kernels
  # with the fix (6.12.119, 6.6.163, 6.1.193, 5.15.226, 5.10.275 and later) do
  # not need it, and it stays harmless there.
  chain frag_guard {
    type filter hook prerouting priority -450; policy accept;
    ip6 nexthdr != 44 exthdr frag exists counter drop
  }

  chain input {
    type filter hook input priority filter; policy drop;

    iif "lo" accept
    ct state established,related accept

    # Operator blacklist drop (permanent bans). Same placement rationale
    # as the CrowdSec drop below: AFTER ct established (an operator who
    # bans their own IP keeps the in-flight session) and BEFORE every
    # accept (a banned IP reaches nothing). Empty set is a no-op.
    ip  saddr @blacklist_v4 drop
    ip6 saddr @blacklist_v6 drop

    # F1 — L4 CrowdSec blocklist drop. Placed AFTER ct established so an
    # in-flight SSH session for an operator who just got their own IP
    # banned isn't terminated mid-keystroke. Placed BEFORE every accept
    # rule so banned IPs can't reach SSH/mail/web/anything. Empty set
    # is a no-op — set is populated only when L4 enforcement is on.
    ip  saddr @crowdsec_blocklist_v4 drop
    ip6 saddr @crowdsec_blocklist_v6 drop

    ip protocol icmp accept
    ip6 nexthdr icmpv6 accept

    # DHCPv6 client. A server's reply comes from its link-local address, port
    # 547, but the request went to a multicast group, so the reply is never
    # "established" — and unlike the DHCPv4 client (a raw socket) the DHCPv6
    # client receives through this chain. Without it a node that takes its
    # IPv6 by DHCPv6 loses it at the next renewal or network restart.
    ip6 saddr fe80::/10 udp sport 547 udp dport 546 accept

    # Public-facing — tenants and operators must always reach these.
    tcp dport 80 accept      # HTTP
    tcp dport 443 accept     # HTTPS
${ssh_rule}

    # Public-key-authenticated UDP — exposure is safe.
    udp dport 51820 accept   # NetBird WireGuard
    udp dport 29899 accept   # NetBird direct connection

    # Pod CIDR — kube-proxy DNATs cluster Service VIPs (e.g. 10.43.0.1
    # → kube-apiserver on host:6443) WITHOUT SNAT, so the packet arrives
    # at the host INPUT chain with the pod's source IP. Calico's
    # natOutgoing POSTROUTING chain SNATs it to the host IP eventually,
    # but on a fresh install there's a race window where in-cluster pods
    # (metrics-server, coredns, calico-apiserver, etc.) crashloop with
    # "i/o timeout" against 10.43.0.1:443 before Calico's NAT rules
    # are active. Pod CIDR is internal cluster traffic only; it isn't
    # routable from outside.
    ip saddr ${POD_CIDR_V4} tcp dport { 6443, 8443, 10250, 5473, 2379-2380 } accept${pod_cidr_v6_rule}

    # Pod CIDR → the node's own DNS resolver. CoreDNS runs 'dnsPolicy: Default'
    # and forwards whatever it cannot answer to the node's /etc/resolv.conf.
    # When a mesh client owns that file the upstream is a HOST-LOCAL address:
    # NetBird rewrites resolv.conf to its own interface IP on hosts that have
    # neither resolvconf nor systemd-resolved for it to integrate with (it
    # leaves the real nameservers in place when either is present — which is
    # why this stays dormant on most nodes). CoreDNS's upstream queries then
    # arrive at the INPUT chain with a POD source IP and fall through to the
    # catch-all drop.
    #
    # The failure is not "external DNS is slower" — it is total: pods inherit
    # the mesh search domain, so any in-pod getaddrinfo for a name with fewer
    # dots than 'ndots' tries '<name>.<mesh-domain>' FIRST, that query
    # blackholes, and glibc aborts the whole search with EAI_AGAIN (it walks
    # past NXDOMAIN, but not past a timeout). platform-api then crashloops in
    # wait-for-db against a perfectly healthy Postgres.
    #
    # Latent by nature: resolv.conf is snapshotted into a pod at CREATION, so
    # already-running CoreDNS pods keep the pre-mesh upstream and the cluster
    # looks fine until something recreates them (a k3s restart re-applying its
    # packaged coredns.yaml is enough).
    #
    # Same "internal cluster traffic only, not routable from outside" reasoning
    # as the control-plane exemption above.
    ip saddr ${POD_CIDR_V4} udp dport 53 accept
    ip saddr ${POD_CIDR_V4} tcp dport 53 accept${pod_cidr_dns_v6_rule}

${cluster_allow}

${calico_wg_rule}

    # Stalwart mail server ports — required for a node carrying the
    # mail StatefulSet's pod (the staging + production overlays pin
    # stalwart-mail Service with externalIPs to the node). Closed-by-
    # default on non-mail clusters has no functional impact since
    # Stalwart isn't listening; opening them on every k3s node keeps
    # the cluster "mail-ready" if the StatefulSet reschedules across
    # nodes (multi-node HA path).
    tcp dport 25 accept      # SMTP
    tcp dport 465 accept     # SMTP submissions (implicit TLS)
    tcp dport 587 accept     # SMTP submission (STARTTLS)
    tcp dport 143 accept     # IMAP
    tcp dport 993 accept     # IMAPS
    tcp dport 110 accept     # POP3
    tcp dport 995 accept     # POP3S
    tcp dport 4190 accept    # ManageSieve

    # Tenant SFTP/SCP/rsync gateway (files.<apex>). Opened on every node for
    # the same reason as the mail ports above: the gateway is a DaemonSet on
    # the control-plane servers, and the apex A records round-robin across
    # them, so any of them may take the connection. Cannot be left to
    # firewall-reconciler — that only opens hostPorts for TENANT namespaces
    # (client-*), and the gateway runs in platform-system.
    tcp dport 23022 accept   # SFTP gateway (hostPort, see k8s/base/sftp-gateway.yaml)

    # Runtime-managed tenant host ports — populated by
    # firewall-reconciler DaemonSet at runtime as Pods land
    # with hostPort or the platform.io/firewall-{tcp,udp}-ports
    # annotations. Bootstrap leaves the sets empty; the reconciler
    # is the only writer. Same chain on server + worker nodes (server-
    # side host ports are gated by an admin toggle in System Settings).
    tcp dport @tenant_ports_tcp accept
    udp dport @tenant_ports_udp accept

    counter drop
  }

  # Traffic the kernel forwards to a pod. A hostPort (Traefik 80/443, mail,
  # SFTP, tenant ports), a NodePort, an externalIP or a LoadBalancer IP is
  # DNAT'd before routing, so it arrives HERE, never at the input chain above,
  # and a packet routed at a pod IP needs no DNAT at all. From inside the
  # cluster (pods, peers, trusted ranges) everything passes and NetworkPolicy
  # decides. From anywhere else only the ports the input chain opens to the
  # public pass, matched on the port the client dialled (ct original): a
  # NodePort, a Service port behind an externalIP or a direct pod address is
  # dropped, as are banned sources. A cloud load balancer that reaches
  # NodePorts needs its source range in trusted_ranges.
  chain forward {
    type filter hook forward priority filter; policy accept;
    ct state established,related accept
    ip  saddr ${POD_CIDR_V4} accept${pod_cidr_forward_v6_rule}
    ip  saddr @cluster_peers_v4 accept
    ip6 saddr @cluster_peers_v6 accept
    ip  saddr @trusted_ranges_v4 accept
    ip6 saddr @trusted_ranges_v6 accept
    ip  saddr @blacklist_v4 drop
    ip6 saddr @blacklist_v6 drop
    ip  saddr @crowdsec_blocklist_v4 drop
    ip6 saddr @crowdsec_blocklist_v6 drop
    ct status dnat meta l4proto tcp ct original proto-dst { 80, 443, 25, 465, 587, 143, 993, 110, 995, 4190, 23022 } accept
    ct status dnat meta l4proto tcp ct original proto-dst @tenant_ports_tcp accept
    ct status dnat meta l4proto udp ct original proto-dst @tenant_ports_udp accept
    counter drop
  }

  chain output {
    type filter hook output priority filter; policy accept;
  }
}

# Last-known-good dynamic set members, re-applied on boot.
#
# nftables restores this file at boot, but it carries only the set
# DECLARATIONS -- set members are runtime state and a reboot discards them.
# The cluster_peers_v4/v6 sets gate inbound etcd/apiserver/kubelet traffic
# under a drop-policy chain, so an empty set after a reboot means no peer can reach
# this node: etcd logs "failed to publish local member to cluster through raft"
# and the node never rejoins.
#
# That deadlocks, because the component that fills the set --
# images/firewall-reconciler -- is a DaemonSet that runs INSIDE the cluster
# this node can no longer join. Measured on staging: a rebooted
# server sat NotReady for 19 minutes, unaffected by the hourly host-config
# converger (which does not touch these sets), and rejoined 21 seconds after
# the members were restored by hand.
#
# So the reconciler now writes its members here on every successful apply, and
# boot replays them. The list can be briefly stale -- a departed peer stays
# allowed until the first reconcile -- which is a far better failure than a
# control-plane node that cannot come back.
include "/etc/nftables.d/*.conf"
NFT

  mkdir -p /etc/nftables.d
  # A glob that matches nothing is tolerated by modern nft, but an explicit
  # placeholder keeps the include meaningful on a fresh host that has not yet
  # had a reconcile pass.
  [ -e /etc/nftables.d/00-placeholder.conf ] || printf '# populated by firewall-reconciler\n' > /etc/nftables.d/00-placeholder.conf
  systemctl enable nftables
  # The RHEL family's nftables.service loads /etc/sysconfig/nftables.conf (empty by
  # default), not /etc/nftables.conf — without this include the platform firewall
  # was gone after the first reboot (measured on Rocky 9: no `inet filter` table at
  # all). Debian/Ubuntu load /etc/nftables.conf directly and are untouched.
  if systemctl cat nftables.service 2>/dev/null | grep -q '^ExecStart=.*/etc/sysconfig/nftables\.conf' \
     && ! grep -qxF 'include "/etc/nftables.conf"' /etc/sysconfig/nftables.conf 2>/dev/null; then
    printf '\n# Insula platform firewall (bootstrap.sh) — loaded at boot by nftables.service.\ninclude "/etc/nftables.conf"\n' >> /etc/sysconfig/nftables.conf
    log "  nftables.service (RHEL family) now loads /etc/nftables.conf at boot."
  fi
  nft -f /etc/nftables.conf
  log "Firewall configured (always-on set mode)."

  # Persist operator-declared posture for the security-probe
  # DaemonSet. Key-value format, KEY=val per line. The file has a
  # directory of its own because the probe mounts that directory —
  # /etc/hosting-platform is /etc/insula, which holds credentials. The
  # old path stays as a RELATIVE symlink for older readers (same layout
  # as host-migration 2026.10.7/0001-firewall-conf-own-directory).
  install -d -m 0755 /etc/hosting-platform/firewall
  if [[ -f /etc/hosting-platform/firewall.conf && ! -L /etc/hosting-platform/firewall.conf ]]; then
    rm -f /etc/hosting-platform/firewall.conf
  fi
  ln -sfn firewall/firewall.conf /etc/hosting-platform/firewall.conf
  # Calico WireGuard is public unless --calico-wg-public=false: list it (51821, and
  # 51822 for IPv6 on dual-stack). The posture page's Calico WireGuard card counts
  # nodes whose list carries 51821 — without it every cluster read "0 of N".
  local public_udp="51820 29899"
  if [[ "$CALICO_WG_PUBLIC" != "false" ]]; then
    public_udp="${public_udp} 51821"
    if [[ "$DUAL_STACK" == true ]]; then public_udp="${public_udp} 51822"; fi
  fi
  cat > /etc/hosting-platform/firewall/firewall.conf <<HPFW
# Written by bootstrap.sh — DO NOT EDIT BY HAND.
# Re-run bootstrap with appropriate flags to change posture.
PUBLIC_TCP_PORTS=$( [[ -n "$SSH_VIA_MESH_IFACE" ]] && echo "80 443" || echo "80 443 22" ) 25 465 587 143 993 110 995 4190 23022
PUBLIC_UDP_PORTS=${public_udp}
SSH_VIA_MESH=${ssh_via_mesh_persist}
SSH_VIA_MESH_INTERFACE=${SSH_VIA_MESH_IFACE}
HPFW
  chmod 0644 /etc/hosting-platform/firewall/firewall.conf

  # Always seed the firewall sets — set mode is the only mode now.
  seed_firewall_sets
  install_peer_firewall_helpers
}

# Seed cluster_peers_v{4,6} + trusted_ranges_v{4,6} nft sets at bootstrap.
#
# cluster_peers seeded with:
#   - this node's primary outbound IPv4 + IPv6 (so the local kubelet
#     etc. trust traffic from self before kube-API knows about us)
#   - the join target's IP from --server, if joining (so we can hit
#     its :6443 to register; the existing peer must have ALREADY added
#     our IP via peer-firewall-add OR via Settings → Cluster Networking
#     → Pre-Enroll Node, which writes a ClusterPendingPeer CRD that the
#     reconciler converges into the existing peers' sets)
#
# trusted_ranges seeded from --allow-source (already validated and
# normalized in parse_args). Once platform-api is up, day-2 management
# is via Settings → Cluster Networking — that page writes
# ClusterTrustedRange CRDs which the reconciler converges. Bootstrap
# entries persist as raw nft set members until the operator either
# adds them via the UI (idempotent, no-op) or removes them.
seed_firewall_sets() {
  log "Seeding firewall nft sets..."
  local local_v4 local_v6 entry
  local_v4=$(detect_local_ipv4 || true)
  local_v6=$(detect_local_ipv6 || true)
  # Each `nft add element` is wrapped in an explicit if/then/else so a
  # non-zero exit (already present, set undeclared) doesn't abort under
  # set -e. Failures are logged but non-fatal — the reconciler DaemonSet
  # repopulates from kube-API once it's running.
  if [[ -n "$local_v4" ]]; then
    if nft add element inet filter cluster_peers_v4 "{ ${local_v4} }" 2>/dev/null; then
      log "  + cluster_peers_v4 ${local_v4} (self)"
    else
      warn "  failed to seed cluster_peers_v4 self ${local_v4}; reconciler will repopulate"
    fi
  fi
  if [[ -n "$local_v6" ]]; then
    if nft add element inet filter cluster_peers_v6 "{ ${local_v6} }" 2>/dev/null; then
      log "  + cluster_peers_v6 ${local_v6} (self)"
    else
      warn "  failed to seed cluster_peers_v6 self ${local_v6}; reconciler will repopulate"
    fi
  fi
  if [[ -n "$K3S_SERVER_IP" ]]; then
    if nft add element inet filter cluster_peers_v4 "{ ${K3S_SERVER_IP} }" 2>/dev/null; then
      log "  + cluster_peers_v4 ${K3S_SERVER_IP} (join target)"
    else
      warn "  failed to seed cluster_peers_v4 join target ${K3S_SERVER_IP}; manual intervention may be required"
    fi
    log ""
    # The advice below is for a node nobody pre-authorised. Printed on a join that was
    # pre-enrolled (the admin panel's own join script), it read as a failure warning.
    if timeout 5 bash -c "</dev/tcp/${K3S_SERVER_IP}/6443" 2>/dev/null; then
      log "  Join target ${K3S_SERVER_IP}:6443 answers this node — it is pre-authorised there."
    else
      log "  IMPORTANT — the join target ${K3S_SERVER_IP}:6443 does not answer this node yet."
      log "  Joining an existing cluster requires this node's IP to be pre-authorised"
      log "  on every existing peer. Either:"
      log "    (a) Pass --pre-enroll-peer ${local_v4} to the FIRST server's bootstrap"
      log "        (seeds cluster_peers_v4 up front; joining bootstraps succeed without"
      log "         further operator action)."
      log "    (b) Settings → Cluster Networking → Pre-Enroll Node (post-install UI path)"
      log "    (c) On each existing peer, run BEFORE this bootstrap:"
      log "          /usr/local/bin/peer-firewall-add ${local_v4}"
      log "  Otherwise this node cannot reach :6443 and the join will hang"
      log "  (k3s.service auto-retries every ~5s; we'll poll for up to 600s)."
    fi
    log ""
  fi
  # Every other peer the join target reported (verify_join_credentials). Only the
  # --server node used to be admitted, so a server join hung whenever the etcd
  # leader was another server: the leader could not reach this node's :2380.
  for entry in "${JOIN_PEERS_V4[@]+"${JOIN_PEERS_V4[@]}"}"; do
    if nft add element inet filter cluster_peers_v4 "{ ${entry} }" 2>/dev/null; then
      log "  + cluster_peers_v4 ${entry} (cluster peer, reported by the join target)"
    else
      warn "  failed to seed cluster_peers_v4 ${entry}; check nft set declaration"
    fi
  done
  for entry in "${JOIN_PEERS_V6[@]+"${JOIN_PEERS_V6[@]}"}"; do
    if nft add element inet filter cluster_peers_v6 "{ ${entry} }" 2>/dev/null; then
      log "  + cluster_peers_v6 ${entry} (cluster peer, reported by the join target)"
    else
      warn "  failed to seed cluster_peers_v6 ${entry}; check nft set declaration"
    fi
  done
  # Pre-enroll peers from --pre-enroll-peer flag (first-server bootstrap
  # path — operator passes joining-node IPs ahead of time so the
  # cluster_peers_v{4,6} sets are populated before the joining bootstraps
  # try to hit :6443. Avoids the chicken-and-egg where the operator would
  # otherwise have to SSH into the first server and run peer-firewall-add
  # for each joining node mid-bootstrap.) Seeded even on join-as-server
  # paths — harmless duplicates get rejected by nft and the rest go in.
  for entry in "${PRE_ENROLL_PEERS_V4[@]+"${PRE_ENROLL_PEERS_V4[@]}"}"; do
    if nft add element inet filter cluster_peers_v4 "{ ${entry} }" 2>/dev/null; then
      log "  + cluster_peers_v4 ${entry} (--pre-enroll-peer)"
    else
      warn "  failed to seed cluster_peers_v4 ${entry}; check nft set declaration"
    fi
  done
  for entry in "${PRE_ENROLL_PEERS_V6[@]+"${PRE_ENROLL_PEERS_V6[@]}"}"; do
    if nft add element inet filter cluster_peers_v6 "{ ${entry} }" 2>/dev/null; then
      log "  + cluster_peers_v6 ${entry} (--pre-enroll-peer)"
    else
      warn "  failed to seed cluster_peers_v6 ${entry}; check nft set declaration"
    fi
  done
  # Seed trusted_ranges from the --allow-source flag entries. Each
  # element was already normalized to a CIDR (with prefix) by
  # parse_allow_source_arg, so no further validation is needed here.
  for entry in "${ALLOW_SOURCE_LIST_V4[@]+"${ALLOW_SOURCE_LIST_V4[@]}"}"; do
    if nft add element inet filter trusted_ranges_v4 "{ ${entry} }" 2>/dev/null; then
      log "  + trusted_ranges_v4 ${entry}"
    else
      warn "  failed to seed trusted_ranges_v4 ${entry}; check nft set declaration"
    fi
  done
  for entry in "${ALLOW_SOURCE_LIST_V6[@]+"${ALLOW_SOURCE_LIST_V6[@]}"}"; do
    if nft add element inet filter trusted_ranges_v6 "{ ${entry} }" 2>/dev/null; then
      log "  + trusted_ranges_v6 ${entry}"
    else
      warn "  failed to seed trusted_ranges_v6 ${entry}; check nft set declaration"
    fi
  done
}

# Install the /usr/local/bin/peer-firewall-{add,remove} helpers —
# break-glass for the bootstrap-time window before a new peer appears
# in kube-API. The preferred path is the admin panel (Settings →
# Cluster Networking → Pre-Enroll Node), which writes a
# ClusterPendingPeer CRD that the reconciler converges. These helpers
# remain installed for emergencies (platform-api unreachable, etc.).
install_peer_firewall_helpers() {
  log "Installing /usr/local/bin/peer-firewall-{add,remove}..."

  cat > /usr/local/bin/peer-firewall-add <<'HELPER'
#!/usr/bin/env bash
# peer-firewall-add — Break-glass: add a cluster peer to the local nft
# set. The admin panel (Settings → Cluster Networking → Pre-Enroll Node)
# is the preferred path. Use this helper only when the platform UI is
# unreachable. The firewall-reconciler DaemonSet converges
# membership from kube-API once the new node has registered.
set -euo pipefail
[[ $# -eq 1 ]] || { echo "usage: $0 <ip>" >&2; exit 2; }
ip="$1"
# Strict IP validation BEFORE handing the value to nft. The element
# expression is concatenated into an nft grammar string downstream;
# without this guard a value like "1.2.3.4 }; flush ruleset" would
# inject arbitrary nft commands at root.
v4_re='^([0-9]{1,3}\.){3}[0-9]{1,3}$'
v6_re='^[0-9a-fA-F:]+$'
if [[ "$ip" =~ $v4_re ]]; then
  set_name=cluster_peers_v4
elif [[ "$ip" =~ $v6_re && "$ip" == *:* ]]; then
  set_name=cluster_peers_v6
else
  echo "error: '$ip' is not a valid IPv4 or IPv6 address" >&2
  exit 2
fi
if ! nft list set inet filter "$set_name" >/dev/null 2>&1; then
  echo "error: nft set '$set_name' does not exist." >&2
  echo "       This node was bootstrapped before always-on set mode landed." >&2
  echo "       Re-run scripts/bootstrap.sh on this node to pick up the new firewall layout." >&2
  exit 1
fi
nft add element inet filter "$set_name" "{ ${ip} }"
echo "Added ${ip} to ${set_name}."
HELPER
  chmod +x /usr/local/bin/peer-firewall-add

  cat > /usr/local/bin/peer-firewall-remove <<'HELPER'
#!/usr/bin/env bash
# peer-firewall-remove — Revoke a cluster peer from the local nft set.
# The reconciler normally handles departures by removing nodes that no
# longer appear in kube-API. Use this only to manually purge an IP
# that won't reappear (abandoned join, decommissioned host).
set -euo pipefail
[[ $# -eq 1 ]] || { echo "usage: $0 <ip>" >&2; exit 2; }
ip="$1"
v4_re='^([0-9]{1,3}\.){3}[0-9]{1,3}$'
v6_re='^[0-9a-fA-F:]+$'
if [[ "$ip" =~ $v4_re ]]; then
  set_name=cluster_peers_v4
elif [[ "$ip" =~ $v6_re && "$ip" == *:* ]]; then
  set_name=cluster_peers_v6
else
  echo "error: '$ip' is not a valid IPv4 or IPv6 address" >&2
  exit 2
fi
if ! nft list set inet filter "$set_name" >/dev/null 2>&1; then
  echo "error: nft set '$set_name' does not exist." >&2
  exit 1
fi
if nft delete element inet filter "$set_name" "{ ${ip} }" 2>/dev/null; then
  echo "Removed ${ip} from ${set_name}."
else
  echo "${ip} was not in ${set_name} (no-op)."
fi
HELPER
  chmod +x /usr/local/bin/peer-firewall-remove
}

seed_cluster_trusted_range_crs() {
  # Apply ClusterTrustedRange CRs from the operator's --allow-source
  # entries (and the auto-detected mesh CIDR) so the
  # firewall-reconciler converges them into trusted_ranges_v{4,6}
  # nft sets across all nodes — and so they survive reconciler ticks
  # (the reconciler's atomic flush+add would otherwise wipe the
  # bootstrap-time-only nft seed on first reconcile).
  #
  # Idempotent: a CR with the same name + spec.cidr is a no-op; a
  # different spec.cidr triggers a reconciler resync. This function
  # is a no-op when the CRD doesn't exist (e.g. the platform overlay
  # is still being applied) — caller retries on the next bootstrap
  # re-run if needed.
  if [[ ${#ALLOW_SOURCE_LIST_V4[@]} -eq 0 && ${#ALLOW_SOURCE_LIST_V6[@]} -eq 0 ]]; then
    return 0
  fi
  if ! kctl get crd clustertrustedranges.networking.insula.host &>/dev/null; then
    log "ClusterTrustedRange CRD not yet applied — skipping CR seed; re-run bootstrap.sh after Flux finishes to pick up."
    return 0
  fi

  log "Seeding ClusterTrustedRange CRs from --allow-source entries..."
  local idx=0
  local entry name
  for entry in "${ALLOW_SOURCE_LIST_V4[@]+"${ALLOW_SOURCE_LIST_V4[@]}"}" \
               "${ALLOW_SOURCE_LIST_V6[@]+"${ALLOW_SOURCE_LIST_V6[@]}"}"; do
    # Deterministic CR name: bootstrap-seed-NN. Allows operators to
    # rename / take ownership via the admin UI later (UI-created CRs
    # use friendly names; the seed CRs stay until explicitly deleted).
    name="bootstrap-seed-$(printf '%02d' $idx)"
    idx=$((idx + 1))
    kctl apply -f - <<CR | grep -v "unchanged" || true
apiVersion: networking.insula.host/v1alpha1
kind: ClusterTrustedRange
metadata:
  name: ${name}
  labels:
    insula.host/seed: bootstrap
spec:
  cidr: ${entry}
  description: bootstrap.sh --allow-source seed (rename via admin UI to take ownership)
  addedBy: bootstrap.sh
CR
    log "  + ClusterTrustedRange/${name} cidr=${entry}"
  done
}

seed_cluster_pending_peer_crs() {
  # Apply ClusterPendingPeer CRs from the operator's --pre-enroll-peer
  # entries. Sister function to seed_cluster_trusted_range_crs — the
  # firewall-reconciler reads ClusterPendingPeer.spec.ip and converges
  # the IPs into cluster_peers_v{4,6} on every node.
  #
  # Why this exists:
  #   seed_firewall_sets() above adds the --pre-enroll-peer entries
  #   directly to nft. That works for the brief window before the
  #   firewall-reconciler DaemonSet starts. Once the reconciler is
  #   running, it computes cluster_peers_v4/v6 as the union of
  #   (Node.status.addresses[InternalIP]) ∪ (ClusterPendingPeer.spec.ip
  #   where not expired). Anything not in that set — including our
  #   bootstrap-time nft entries — gets reaped on the next tick (~5s).
  #   Joining peers whose own k3s.service hadn't yet succeeded would
  #   then see their pre-enrolled IP disappear, the firewall would
  #   drop their :6443 connect, k3s would loop forever.
  #
  # Fix: also create durable ClusterPendingPeer CRs so the reconciler
  # keeps the entries in place until the joining node is fully
  # registered (at which point the CR can be deleted by an operator,
  # or it can age out via the CRD's expiration mechanism).
  #
  # Idempotent: same name + same spec = no-op. Different IPs would
  # update — but our names embed the IP so the diff stays minimal.
  if [[ ${#PRE_ENROLL_PEERS_V4[@]} -eq 0 && ${#PRE_ENROLL_PEERS_V6[@]} -eq 0 ]]; then
    return 0
  fi
  if ! kctl get crd clusterpendingpeers.networking.insula.host &>/dev/null; then
    log "ClusterPendingPeer CRD not yet applied — skipping CR seed; re-run bootstrap.sh after Flux finishes to pick up."
    return 0
  fi

  log "Seeding ClusterPendingPeer CRs from --pre-enroll-peer entries..."
  # Sanitize IPs into RFC-1123-compliant CR names: replace colons +
  # dots with hyphens, then collapse runs of hyphens (IPv6 compressed
  # `::` would otherwise produce `--` which k8s rejects as an invalid
  # name). Example: `2a01:4f8:1c17:5d0f::1` → `2a01-4f8-1c17-5d0f-1`.
  local entry name safe_name
  for entry in "${PRE_ENROLL_PEERS_V4[@]+"${PRE_ENROLL_PEERS_V4[@]}"}" \
               "${PRE_ENROLL_PEERS_V6[@]+"${PRE_ENROLL_PEERS_V6[@]}"}"; do
    safe_name=$(echo "$entry" | tr ':.' '-' | sed 's/--*/-/g; s/^-//; s/-$//' | tr 'A-Z' 'a-z')
    name="bootstrap-seed-${safe_name}"
    # spec.role: 'server' is a safe default — the reconciler doesn't
    # actually distinguish server vs worker for firewall purposes,
    # both need the same control-plane port allowance from cluster_peers.
    # ttlSeconds=86400 (24h): the bootstrap → 2nd-server-join window
    # can be 30+ min if the first server is doing slow Flux work, and
    # the CRD's 30-min default could expire mid-join. 24h gives the
    # operator a full day; the reconciler's sweeper deletes the CR
    # automatically once the corresponding Node appears in kube-API.
    kctl apply -f - <<CR | grep -v "unchanged" || true
apiVersion: networking.insula.host/v1alpha1
kind: ClusterPendingPeer
metadata:
  name: ${name}
  labels:
    insula.host/seed: bootstrap
spec:
  ip: ${entry}
  role: server
  hostname: bootstrap-seed
  addedBy: bootstrap.sh
  ttlSeconds: 86400
CR
    log "  + ClusterPendingPeer/${name} ip=${entry}"
  done
}

configure_fail2ban() {
  if [[ "$SKIP_HARDENING" == true ]]; then
    log "Skipping fail2ban (--skip-hardening)."
    return 0
  fi
  if marker_exists "fail2ban-configured"; then
    log "fail2ban already configured, skipping."
    return 0
  fi

  log "Configuring fail2ban..."
  cat > /etc/fail2ban/jail.local <<'EOF'
[DEFAULT]
bantime  = 3600
findtime = 600
maxretry = 5
backend  = systemd

[sshd]
enabled = true
port    = ssh
filter  = sshd
maxretry = 3
EOF

  systemctl enable fail2ban
  systemctl restart fail2ban
  marker_set "fail2ban-configured"
  log "fail2ban configured."
}

# Unattended OS security updates.
#
# WHY THIS EXISTS AT ALL: nothing here installed or configured
# unattended-upgrades / dnf-automatic. Debian's stock apt-daily.timer and
# apt-daily-upgrade.timer ARE enabled out of the box, so `systemctl list-timers`
# showed a daily "apt upgrade" job firing successfully — but apt.systemd.daily
# consults APT::Periodic::Unattended-Upgrade, which was unset, and the package
# providing the actual upgrade step was never installed. The timers ran every
# day and installed nothing. Measured on the production node: 21 upgradable,
# 20 of them security, including libssl3t64 and libexpat1.
#
# REACH: this function is bootstrap-only, i.e. FRESH INSTALLS. Existing clusters
# are converged by the matching host-migration (ADR-045 W10c) shipped in the
# same release — see platform/host-migrations/*/0001-unattended-security-updates.sh.
# Keep the two in step; they deliberately write byte-identical files.
#
# NO AUTOMATIC REBOOT. A kernel or libssl update needs a restart to take effect,
# and on a single-node cluster an unattended reboot is an unannounced outage.
# Patches are installed automatically; taking them into use stays a planned,
# operator-driven drain. `needrestart`/`/var/run/reboot-required` still flags it.
configure_auto_updates() {
  if [[ "$SKIP_HARDENING" == true ]]; then
    log "Skipping unattended security updates (--skip-hardening)."
    return 0
  fi
  if marker_exists "auto-updates-configured"; then
    log "Unattended security updates already configured, skipping."
    return 0
  fi

  log "Configuring unattended security updates..."
  if [[ "$OS_FAMILY" == "debian" ]]; then
    # Turn the stock apt timers into something that actually installs.
    cat > /etc/apt/apt.conf.d/20auto-upgrades <<'AUTOUPGRADES'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
AUTOUPGRADES

    # 99- so it is read LAST and wins over the distro's 50unattended-upgrades.
    # Deliberately overrides ONLY reboot/mail behaviour: the shipped default
    # already restricts Origins-Pattern to the running distro's -security
    # suite, and hand-writing origin patterns here is how you silently end up
    # matching nothing on the next release (Debian and Ubuntu spell them
    # differently, and the codename is interpolated by u-u itself).
    cat > /etc/apt/apt.conf.d/99platform-unattended-upgrades <<'PLATFORMUU'
// Managed by Insula bootstrap.sh / host-migrations. Security updates are
// installed automatically; the reboot they may require is NOT taken
// automatically — see configure_auto_updates() in bootstrap.sh.
Unattended-Upgrade::Automatic-Reboot "false";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "false";
Unattended-Upgrade::Mail "";
PLATFORMUU

    systemctl enable --now apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
  else
    # dnf-automatic has no drop-in directory, so keys are edited in place
    # rather than the file rewritten — an operator may have tuned it.
    local conf=/etc/dnf/automatic.conf
    if [[ -f "$conf" ]]; then
      _set_dnf_automatic_key "$conf" upgrade_type security
      _set_dnf_automatic_key "$conf" apply_updates yes
      _set_dnf_automatic_key "$conf" reboot never
    else
      log "WARNING: ${conf} missing — dnf-automatic may not be installed; skipping its configuration."
    fi
    # RHEL 9 / AL2023 ship dnf-automatic.timer; older builds used
    # dnf-automatic-install.timer. Enable whichever exists.
    systemctl enable --now dnf-automatic.timer >/dev/null 2>&1 \
      || systemctl enable --now dnf-automatic-install.timer >/dev/null 2>&1 \
      || log "WARNING: no dnf-automatic timer found to enable."
  fi

  marker_set "auto-updates-configured"
  log "Unattended security updates configured (no automatic reboot)."
}

# Set KEY = VALUE in a dnf-automatic ini, replacing an existing assignment or
# appending under [commands]. Idempotent: re-running leaves the file unchanged.
_set_dnf_automatic_key() {
  local file="$1" key="$2" val="$3"
  if grep -qE "^[[:space:]]*${key}[[:space:]]*=" "$file"; then
    sed -i -E "s|^[[:space:]]*${key}[[:space:]]*=.*|${key} = ${val}|" "$file"
  elif grep -qE '^\[commands\]' "$file"; then
    sed -i -E "s|^\[commands\]|[commands]\n${key} = ${val}|" "$file"
  else
    printf '[commands]\n%s = %s\n' "$key" "$val" >> "$file"
  fi
}

verify_underlay() {
  # Bootstrap does NOT install or enrol any VPN/mesh tooling — that's a
  # sysadmin responsibility, performed before this script runs. With
  # always-on set mode, an underlay is no longer required for the
  # firewall to be safe (cluster_peers + trusted_ranges + the reconciler
  # cover that). The remaining role of this function is narrow: when
  # the operator passed --cluster-network-cidr (explicit OR auto-
  # detected from wt0/tailscale0), k3s will be told to bind/advertise
  # an IP inside that CIDR. Verify the host actually has such an IP,
  # to fail loud rather than letting k3s pick a default-route IP and
  # silently advertise the public address.
  if [[ -n "$NODEIP_PIN_CIDR" ]]; then
    local ip
    ip=$(resolve_cluster_network_ip)
    if [[ -z "$ip" ]]; then
      error "No host IP found inside --cluster-network-cidr ${CLUSTER_NETWORK_CIDR}.
       Bring up your VPN (NetBird/Tailscale: 'netbird up' / 'tailscale up')
       or attach the host to its private VLAN BEFORE running bootstrap.
       This script does not install or enrol VPN tooling."
    fi
    log "Underlay OK: host IP ${ip} is inside ${NODEIP_PIN_CIDR}."
  fi
}

# ─── Phase 2: k3s + Calico ───────────────────────────────────────────────────

# M1 C5: pin Helm-managed system components to nodes labelled
# insula.host/node-role=server and add a toleration for
# the server-only taint. The Kustomize system-node-affinity component
# handles base/overlay manifests; this function covers the Helm
# installs (flux-system, cert-manager, sealed-secrets) and adds the
# server-only toleration to the DaemonSets that need to run on every
# node (ingress-nginx, longhorn-system).
#
# Distinction:
#   - Control-plane only (nodeSelector + toleration):
#       flux-system/*, cert-manager/*, sealed-secrets-controller
#   - Runs on every node, needs toleration only so it schedules onto
#     tainted servers too:
#       ingress-nginx (DaemonSet), longhorn-system/* (Manager DaemonSet,
#       instance-manager DaemonSet, UI Deployment)
#
# Idempotent: strategic-merge patches against stable structure; re-runs
# produce no churn. Safe to call on both fresh installs and upgrades.
# No-op outside server mode.
# Keep the two replicas of each HA operator on different servers. The
# storage-policy reconciler scales these to two in HA; with no spread rule both
# replicas land on one server whenever only one can take a pod, and stay there
# (seen on production: one server powered off, another cordoned). One replica
# per server, hard, counted per rollout revision. A down or cordoned server
# still counts, so a replacement waits for it instead of doubling up; on a
# single server it is moot. platform-api cannot do this itself — its admission
# policy keeps it out of these namespaces. Same rule, same list as host-migration
# 2026.10.12/0001-leader-elect-one-replica-per-server.sh (existing clusters).
spread_leader_elect_components() {
  if [[ "$NODE_ROLE" != "server" ]]; then
    return 0
  fi
  export KUBECONFIG
  local t ns name owner rules selector
  for t in \
      cert-manager/cert-manager \
      cert-manager/cert-manager-cainjector \
      cert-manager/cert-manager-webhook \
      flux-system/kustomize-controller \
      flux-system/helm-controller \
      flux-system/notification-controller \
      kube-system/sealed-secrets-controller \
      kube-system/snapshot-controller \
      cnpg-system/cnpg-cloudnative-pg; do
    ns="${t%%/*}"; name="${t#*/}"
    kubectl -n "$ns" get deployment "$name" -o name >/dev/null 2>&1 || continue
    owner=$(kubectl -n "$ns" get deployment "$name" -o jsonpath='{.metadata.labels.kustomize\.toolkit\.fluxcd\.io/name}' 2>/dev/null || true)
    [[ -n "$owner" ]] && continue
    rules=$(kubectl -n "$ns" get deployment "$name" \
      -o jsonpath='{range .spec.template.spec.topologySpreadConstraints[*]}{.topologyKey}{"/"}{.whenUnsatisfiable}{"\n"}{end}' 2>/dev/null || true)
    printf '%s\n' "$rules" | grep -qx 'kubernetes.io/hostname/DoNotSchedule' && continue
    selector=$(kubectl -n "$ns" get deployment "$name" -o jsonpath='{.spec.selector.matchLabels}' 2>/dev/null || true)
    [[ "$selector" == '{'*'}' ]] || continue
    kubectl -n "$ns" patch deployment "$name" --type=strategic -p \
      "{\"spec\":{\"template\":{\"spec\":{\"topologySpreadConstraints\":[{\"maxSkew\":1,\"topologyKey\":\"kubernetes.io/hostname\",\"whenUnsatisfiable\":\"DoNotSchedule\",\"matchLabelKeys\":[\"pod-template-hash\"],\"labelSelector\":{\"matchLabels\":${selector}}}]}}}}" >/dev/null 2>&1 || true
  done
}

pin_system_components_to_servers() {
  if [[ "$NODE_ROLE" != "server" ]]; then
    return 0
  fi
  export KUBECONFIG

  log "Pinning Helm-managed system components to server nodes..."

  # Topology spread is NOT patched here any more. The platform Deployments are
  # Flux-managed and their replicas/spread belong to the HA-tier reconciler
  # (platform-storage-policy); patching them from bootstrap only ever took
  # effect on a RE-RUN or a server JOIN (on a fresh install they do not exist
  # yet) and then fought both owners — each patch a rolling restart of the API
  # and both panels. CoreDNS keeps k3s's own spread (hostname, DoNotSchedule),
  # which k3s re-applies on every server start anyway.
  local server_patch
  server_patch='{"spec":{"template":{"spec":{"affinity":{"nodeAffinity":{"requiredDuringSchedulingIgnoredDuringExecution":{"nodeSelectorTerms":[{"matchExpressions":[{"key":"insula.host/node-role","operator":"In","values":["server"]}]}]}}},"tolerations":[{"key":"insula.host/server-only","operator":"Equal","value":"true","effect":"NoSchedule"}]}}}}'
  local toleration_only_patch
  toleration_only_patch='{"spec":{"template":{"spec":{"tolerations":[{"key":"insula.host/server-only","operator":"Equal","value":"true","effect":"NoSchedule"}]}}}}'

  # Control-plane-only (pin to server + tolerate server-only taint).
  # `|| true` because not every combination is guaranteed to exist on
  # every run (e.g. flux might be skipped via --skip-flux).
  for ns_name in \
      "flux-system:source-controller" \
      "flux-system:kustomize-controller" \
      "flux-system:helm-controller" \
      "flux-system:notification-controller" \
      "cert-manager:cert-manager" \
      "cert-manager:cert-manager-webhook" \
      "cert-manager:cert-manager-cainjector" \
      "kube-system:sealed-secrets-controller"; do
    local ns="${ns_name%%:*}"
    local name="${ns_name#*:}"
    kubectl patch deployment "$name" -n "$ns" \
      --type=strategic \
      --patch="$server_patch" 2>/dev/null || true
  done

  # Leader-elect operators that may run on any node but must keep starting on
  # a server whose tenants were drained (server-only taint): APPEND the
  # toleration — a strategic patch would replace their whole list. Same as
  # host-migration 2026.10.12/0002 on existing clusters.
  local tols
  for ns_name in \
      "kube-system:snapshot-controller" \
      "cnpg-system:cnpg-cloudnative-pg"; do
    local ns="${ns_name%%:*}"
    local name="${ns_name#*:}"
    kubectl -n "$ns" get deployment "$name" -o name >/dev/null 2>&1 || continue
    tols=$(kubectl -n "$ns" get deployment "$name" \
      -o jsonpath='{range .spec.template.spec.tolerations[*]}{.key}{"|"}{.operator}{"\n"}{end}' 2>/dev/null || true)
    printf '%s\n' "$tols" | grep -qE '^(insula\.host/server-only\||\|Exists$)' && continue
    if [[ -n "$tols" ]]; then
      kubectl -n "$ns" patch deployment "$name" --type=json \
        -p '[{"op":"add","path":"/spec/template/spec/tolerations/-","value":{"key":"insula.host/server-only","operator":"Exists","effect":"NoSchedule"}}]' >/dev/null 2>&1 || true
    else
      kubectl -n "$ns" patch deployment "$name" --type=json \
        -p '[{"op":"add","path":"/spec/template/spec/tolerations","value":[{"key":"insula.host/server-only","operator":"Exists","effect":"NoSchedule"}]}]' >/dev/null 2>&1 || true
    fi
  done

  # Runs on every node (DaemonSets) — needs toleration only so it
  # schedules onto tainted servers. Without this, a server that opts
  # into server-only (host-tenant-workloads=false) would lose
  # the Traefik DaemonSet and break public traffic to tenants on other nodes.
  for ns_name in \
      "traefik:traefik" \
      "longhorn-system:longhorn-manager" \
      "longhorn-system:longhorn-driver-deployer" \
      "longhorn-system:longhorn-ui" \
      "longhorn-system:csi-attacher" \
      "longhorn-system:csi-provisioner" \
      "longhorn-system:csi-resizer" \
      "longhorn-system:csi-snapshotter"; do
    local ns="${ns_name%%:*}"
    local name="${ns_name#*:}"
    # Try Deployment first, then DaemonSet — some are DaemonSets
    # (traefik, longhorn-manager), others Deployments (csi-*, UI).
    kubectl patch deployment "$name" -n "$ns" \
      --type=strategic \
      --patch="$toleration_only_patch" 2>/dev/null \
    || kubectl patch daemonset "$name" -n "$ns" \
      --type=strategic \
      --patch="$toleration_only_patch" 2>/dev/null \
    || true
  done

  # efficiency audit: bump under-provisioned memory requests
  # to 128Mi on system daemons whose default install values don't reflect
  # actual usage. This is scheduler-accuracy correction — actual memory
  # use is unchanged, but the scheduler will now refuse to over-pack a
  # node based on ground-truth needs, eliminating the 0/0/0 OOM-kill
  # surprise pattern observed pre-audit. Helm-installed daemons (ingress-
  # nginx + Longhorn + CNPG) get their bumps in their respective
  # `--set` flags above; Flux + Tigera ship fixed manifests, so we
  # patch them post-install here.
  bump_request_memory() {
    local ns="$1" name="$2" container="$3" cpu="$4" mem="$5"
    local patch
    patch='{"spec":{"template":{"spec":{"containers":[{"name":"'"$container"'","resources":{"requests":{"cpu":"'"$cpu"'","memory":"'"$mem"'"}}}]}}}}'
    kubectl patch deployment "$name" -n "$ns" --type=strategic --patch="$patch" 2>/dev/null \
      || kubectl patch daemonset "$name" -n "$ns" --type=strategic --patch="$patch" 2>/dev/null \
      || true
  }

  # Flux controllers — manifests ship without resource requests, every
  # pod schedules with 0 requests until k8s OOMs. 128Mi covers steady-
  # state observation: 90-110 Mi resident across all four.
  bump_request_memory flux-system source-controller manager 50m 128Mi
  bump_request_memory flux-system kustomize-controller manager 50m 128Mi
  bump_request_memory flux-system helm-controller manager 50m 128Mi
  bump_request_memory flux-system notification-controller manager 50m 128Mi
  # image-reflector-controller + image-automation-controller
  # removed from the platform — replaced by the in-CI tag-pin step in
  # .github/workflows/build-deploy.yml. Saves ~333 Mi RAM per cluster
  # and removes the long-lived PAT auth surface that broke.
  # No bump_request_memory entries needed; the deployments don't exist.

  # Tigera operator — sole calico-operator pod, ships with no requests.
  bump_request_memory tigera-operator tigera-operator tigera-operator 50m 128Mi

  # ...and with no priorityClassName either, which makes every graceful reboot
  # emit a flood of rejected pods. At priority 0 the operator is in the FIRST
  # group kubelet drains (30s of the 120s shutdownGracePeriodByPodPriority
  # budget). It reaches a terminal phase while the node is still Ready and
  # schedulable, its ReplicaSet creates a replacement, the scheduler binds that
  # back onto the draining node — the operator tolerates every taint by design
  # — and kubelet rejects it with "Pod was rejected as the node is shutting
  # down". The loop then repeats for the rest of the drain: 822 Failed pod
  # objects from ONE production reboot, ~9/second.
  #
  # system-cluster-critical is what the rest of the Calico stack in
  # calico-system already carries; it moves the operator to the LAST drain
  # group. That shortens the loop to that group's 20s, not to nothing: 508
  # Failed pods from one later production reboot.
  #
  # So the operator also sleeps in preStop. A ReplicaSet replaces a pod only
  # once it is terminal, and a sleeping pod stays Running for the whole group
  # window (the kubelet caps the sleep at the group's 20s), so no replacement
  # exists while the kubelet can still reject one. 25s; the Deployment's
  # terminationGracePeriodSeconds is 60. The sleep action is the kubelet's own,
  # no binary in the image.
  #
  # NOT fixable by narrowing the tolerations — the blanket NoSchedule/NoExecute
  # tolerations are what let CNI bootstrap past
  # node.kubernetes.io/network-unavailable on a cold boot. Existing clusters get
  # these via host-migrations 2026.9.5/0001 and 2026.11.7/0001.
  kubectl patch deployment tigera-operator -n tigera-operator --type=strategic \
    --patch='{"spec":{"template":{"spec":{"priorityClassName":"system-cluster-critical","containers":[{"name":"tigera-operator","lifecycle":{"preStop":{"sleep":{"seconds":25}}}}]}}}}' \
    2>/dev/null || true

  # M12: CoreDNS to 2 replicas (3 with 3+ servers) — k3s ships 1, a single
  # point of DNS failure. Replicas only: k3s's packaged manifest already
  # spreads it (hostname, DoNotSchedule) and re-applies its pod template on
  # every server start, so a template patch here was reverted on the next k3s
  # restart and rolled CoreDNS twice per restart.
  if kubectl get deploy coredns -n kube-system &>/dev/null 2>&1; then
    local desired=2
    local nodes
    nodes=$(kubectl get nodes -l insula.host/node-role=server --no-headers 2>/dev/null | wc -l)
    if [[ "$nodes" -ge 3 ]]; then desired=3; fi
    log "Scaling CoreDNS to ${desired} replicas."
    kubectl scale deployment/coredns -n kube-system --replicas="$desired" 2>/dev/null || true
  fi

  log "Helm component pinning applied."
}

# M1: apply the platform-managed role + host-tenant-workloads labels
# (and the server-only taint when applicable) to this node. The backend
# node-sync reconciler treats these labels as authoritative — changing
# them via `kubectl label --overwrite` is the operator-supported path
# to re-role a node after initial provisioning.
#
# Worker caveat: this runs locally with `kubectl` against
# /etc/rancher/k3s/k3s.yaml, which only exists on server nodes. On
# worker nodes we log an instruction for the operator to re-run from
# the control plane; the default unlabeled convention (worker role,
# canHostClientWorkloads=true) matches the migration defaults, so
# most workers don't need this step.
apply_node_labels_and_taints() {
  local node_name
  node_name="${K8S_NODE_NAME}"

  if [[ "$NODE_ROLE" == "worker" ]]; then
    log "Worker node labelling must be applied from the control plane."
    log "  After this script completes, run on the server:"
    log "    kubectl label node ${node_name} insula.host/node-role=worker --overwrite"
    log "    kubectl label node ${node_name} insula.host/host-tenant-workloads=${HOST_CLIENT_WORKLOADS} --overwrite"
    log "  (Unlabeled nodes default to worker/true — skipping the above is fine for vanilla workers.)"
    return 0
  fi

  # Server path: kubeconfig is local, kubectl works.
  export KUBECONFIG

  # The node-role label is ALWAYS stamped — it's the platform's source
  # of truth for distinguishing servers from workers and is consumed by
  # affinity rules across the platform. Idempotent via --overwrite.
  kubectl label node "${node_name}" \
    "insula.host/node-role=${NODE_ROLE}" \
    --overwrite

  # host-tenant-workloads label + server-only taint: stamp ONLY when
  # the operator passed an explicit --host-tenant-workloads value.
  # When unset (parse_args left HOST_CLIENT_WORKLOADS empty for the
  # server role), defer to platform-api's k8s-sync reconciler which
  # reads the admin Setting `newServerHostsTenantWorkloads` (defaults
  # ON) and stamps the label on its next cycle. Stamping anything
  # here would override the Setting permanently — see the
  # `hasExplicitHostLabel` short-circuit in
  # backend/src/modules/nodes/k8s-sync.ts.
  if [[ -z "$HOST_CLIENT_WORKLOADS" ]]; then
    log "Labelling ${node_name}: role=${NODE_ROLE} (host-tenant-workloads deferred to admin Setting via k8s-sync reconciler)"
  else
    log "Labelling ${node_name}: role=${NODE_ROLE}, host-tenant-workloads=${HOST_CLIENT_WORKLOADS} (explicit --host-tenant-workloads override)"
    kubectl label node "${node_name}" \
      "insula.host/host-tenant-workloads=${HOST_CLIENT_WORKLOADS}" \
      --overwrite
    if [[ "$HOST_CLIENT_WORKLOADS" == "false" ]]; then
      log "Applying server-only taint (NoSchedule) — tenant pods will not schedule here."
      kubectl taint node "${node_name}" \
        "insula.host/server-only=true:NoSchedule" \
        --overwrite
    else
      log "Removing any server-only taint — this server will accept tenant pods."
      kubectl taint node "${node_name}" \
        "insula.host/server-only:NoSchedule-" \
        2>/dev/null || true
    fi
  fi

  # NOTE: the Longhorn node-tag step has moved out of this function.
  # It now runs from main() AFTER apply_platform_manifests so the
  # admission webhook is guaranteed to have endpoints by the time we
  # patch — see tag_longhorn_node_for_system_replicas() and
  # project_testing_bootstrap_2026_05_08.md issue 2.
}

# Idempotent — patches Longhorn Node CR so BOTH .spec.tags AND each
# disk's .spec.disks.<id>.tags include "system". Both are required by
# the platform's longhorn-system-local StorageClass (nodeSelector +
# replica scheduler match against both). Self-contained: waits for the
# admission webhook AND for the Node CR, then verifies the patch stuck
# (Longhorn's config-map controller can clobber spec mid-startup).
apply_longhorn_node_tag() {
  local node_name="$1"
  local i

  # Wait for the longhorn-admission-webhook to have ready endpoints.
  # Without this, the patch is silently rejected ("no endpoints
  # available for service longhorn-admission-webhook") and tags=[]
  # on the Node CR — every system-tier PVC then sticks Pending with
  # "specified node tag system does not exist". Caught on the
  # testing.example.test bootstrap (51s gap between
  # tag patch attempt and webhook becoming ready).
  log "  waiting for longhorn-admission-webhook endpoints (max 5 min)..."
  i=0
  while ! kctl get endpoints -n longhorn-system longhorn-admission-webhook \
            -o jsonpath='{.subsets[0].addresses[0].ip}' 2>/dev/null \
            | grep -q '[0-9]'; do
    i=$((i + 5))
    if [[ "$i" -ge 300 ]]; then
      error "  longhorn-admission-webhook never became ready in 5 min."
    fi
    sleep 5
  done

  # Wait for Longhorn Node CR (created asynchronously by longhorn-manager). On a
  # freshly-JOINED node the manager DaemonSet pod must schedule + start + register
  # first. On constrained/slow hardware that races the EXISTING managers reconciling
  # shared Longhorn settings (e.g. guaranteed-instance-manager-cpu): the joiner hits an
  # optimistic-concurrency conflict ("the object has been modified") and crash-loops a
  # few times before it wins the write and registers — SELF-HEALING, but it can take
  # 5-8 min on a loaded VM host. Wait 10 min rather than fail an otherwise-fine join.
  # (Observed on the VM tier's HA join; the node registered after 5 restarts.)
  i=0
  while ! kubectl get node.longhorn.io -n longhorn-system "$node_name" >/dev/null 2>&1; do
    i=$((i + 2))
    if [[ "$i" -ge 600 ]]; then
      error "  longhorn node.${node_name} did not register within 600s."
    fi
    sleep 2
  done

  log "Tagging Longhorn node ${node_name} with 'system' (node + all disks)..."

  # Up to ${max} attempts (~8s each ⇒ ~3 min cap). Each attempt re-reads the
  # node, applies the tags via SSA (so additions merge cleanly on re-runs),
  # then verifies via fresh re-read. Two things need waiting-out: the
  # config-map controller occasionally clobbers spec.tags shortly after
  # manager startup, AND on a freshly-JOINED node (esp. constrained/slow
  # hardware) the node.longhorn.io CR + its discovered disks take a while to
  # register, so early attempts see an empty CR (node='' disks='').
  local attempt nodetag disktag max=24
  for attempt in $(seq 1 "$max"); do
    kubectl get node.longhorn.io -n longhorn-system "$node_name" -o json \
      | jq '.spec.tags = ["system"] | .spec.disks |= map_values(.tags = ["system"])' \
      | kubectl apply --server-side --force-conflicts \
                      --field-manager=bootstrap-longhorn-tag -f - >/dev/null 2>&1 || true

    sleep 3
    nodetag=$(kubectl get node.longhorn.io -n longhorn-system "$node_name" \
                -o jsonpath='{.spec.tags[?(@=="system")]}' 2>/dev/null)
    # Concatenated count: at least one disk tagged "system" — empty
    # disk maps would yield "" which fails the check.
    disktag=$(kubectl get node.longhorn.io -n longhorn-system "$node_name" \
                -o jsonpath='{.spec.disks.*.tags[?(@=="system")]}' 2>/dev/null)
    if [[ "$nodetag" == "system" && "$disktag" == *"system"* ]]; then
      log "  longhorn ${node_name} tagged on attempt ${attempt} (node='${nodetag}', disks contain 'system')."
      return 0
    fi
    log "  attempt ${attempt}/${max}: tag did not stick (node='${nodetag}', disks='${disktag}'); retrying..."
    sleep 5
  done

  error "  longhorn node tag never stuck after ${max} attempts — system-tier PVCs will fail to provision."
}

# Public entry: idempotent, safe to re-run. Workers stay untagged
# (tenant SC has no nodeSelector). For workers this function is
# called from the control plane via integration scripts, not from
# the worker's own bootstrap.
tag_longhorn_node_for_system_replicas() {
  if [[ "$NODE_ROLE" == "worker" ]]; then
    log "Worker node — Longhorn 'system' tag is server-only, skipping."
    return 0
  fi
  apply_longhorn_node_tag "${K8S_NODE_NAME}"
}

# ── Node identity ───────────────────────────────────────────────────────────
# k3s names its node after the HOSTNAME unless told otherwise, and re-reads it
# at every start. A hostname reset at boot (a provider's cloud-init) therefore
# registered a production server as a NEW node beside its own NotReady one —
# Calico refused it (same addresses), and both node objects carried the same
# etcd member. The name is decided once (resolve_k8s_node_name) and pinned in a
# k3s drop-in before k3s first starts (pin_k3s_node_name); every later step
# uses K8S_NODE_NAME. Existing nodes: host-migration 2026.10.12/0003-pin-k3s-node-name.
K8S_NODE_NAME_DROPIN=/etc/rancher/k3s/config.yaml.d/10-node-name.yaml
K8S_NODE_NAME_RE='^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$'

# node-name values already in k3s's config (config.yaml or a drop-in), one per
# line. A line that mentions node-name in any other form (block scalar, flow
# style) prints "?unreadable:<line>" — refused by the caller, never guessed at.
k3s_pinned_node_names() {
  local line v
  { cat /etc/rancher/k3s/config.yaml /etc/rancher/k3s/config.yaml.d/*.yaml 2>/dev/null || true; } \
    | { grep -E 'node-name' || true; } | { grep -vE '^[[:space:]]*#' || true; } \
    | while IFS= read -r line; do
        [[ -z "$line" ]] && continue
        v="$(printf '%s\n' "$line" | sed -nE "s/^[\"']?node-name[\"']?[[:space:]]*:[[:space:]]*[\"']?([a-z0-9]([-a-z0-9.]*[a-z0-9])?)[\"']?[[:space:]]*(#.*)?\$/\1/p")"
        if [[ -n "$v" ]]; then echo "$v"; else echo "?unreadable:${line}"; fi
      done | sort -u
}

# The name this host's kubelet authenticates as, when k3s has run here before.
k3s_registered_node_name() {
  local cert=/var/lib/rancher/k3s/agent/client-kubelet.crt
  [[ -s "$cert" ]] && command -v openssl >/dev/null 2>&1 || return 0
  openssl x509 -in "$cert" -noout -subject -nameopt multiline 2>/dev/null \
    | sed -n 's/^[[:space:]]*commonName[[:space:]]*=[[:space:]]*system:node://p' | head -1 || true
}

# An existing node keeps its name: a pin first, then the name k3s registered
# with; only a host k3s never ran on takes --node-name or the hostname.
resolve_k8s_node_name() {
  local pinned registered member calico_node candidate
  pinned="$(k3s_pinned_node_names)"
  if grep -q '^?unreadable:' <<<"$pinned"; then
    error "k3s's config sets node-name in a form this script cannot read ($(grep -m1 '^?unreadable:' <<<"$pinned" | cut -d: -f2-)) — write it as 'node-name: <name>'."
  fi
  if [[ "$(printf '%s\n' "$pinned" | grep -c . || true)" -gt 1 ]]; then
    error "k3s's config pins more than one node-name ($(printf '%s ' $pinned)) — fix /etc/rancher/k3s/config.yaml[.d] first."
  fi
  registered="$(k3s_registered_node_name)"
  if [[ -s /var/lib/rancher/k3s/agent/client-kubelet.crt && -z "$registered" ]] && command -v openssl >/dev/null 2>&1; then
    error "cannot read this host's node name from /var/lib/rancher/k3s/agent/client-kubelet.crt — k3s ran here before, so its name must be kept. Check the file, or pass the name with --node-name only on a host k3s never ran on."
  fi
  if [[ -n "$pinned" && -n "$registered" && "$pinned" != "$registered" ]]; then
    error "k3s's config pins '${pinned}' but this host's kubelet is registered as '${registered}'. Resolve that first (Nodes & cluster → When a node comes back under another name)."
  fi
  if [[ -s /var/lib/rancher/k3s/server/db/etcd/name ]]; then
    member="$(sed -E 's/-[0-9a-f]{8}$//' /var/lib/rancher/k3s/server/db/etcd/name | head -1)"
    if [[ -n "$registered" && "$member" != "$registered" ]]; then
      error "this server's kubelet is registered as '${registered}' but its etcd member was created as '${member}' — it came back under a new name. Recover first (Nodes & cluster → When a node comes back under another name)."
    fi
  fi
  # Calico writes its name only once its address-conflict check passed, so a
  # node that came back under a new name (worker or server) leaves the true name here.
  if [[ -s /var/lib/calico/nodename && -n "$registered" ]]; then
    calico_node="$(head -1 /var/lib/calico/nodename | tr -d '[:space:]')"
    if [[ -n "$calico_node" && "$calico_node" != "$registered" ]]; then
      error "this host's kubelet is registered as '${registered}' but Calico last ran here as '${calico_node}' — it came back under a new name. Recover first (Nodes & cluster → When a node comes back under another name)."
    fi
  fi
  if [[ -n "$pinned" ]]; then candidate="$pinned"
  elif [[ -n "$registered" ]]; then candidate="$registered"
  elif [[ -n "$NODE_NAME_FLAG" ]]; then candidate="$NODE_NAME_FLAG"
  else candidate="$(uname -n | tr '[:upper:]' '[:lower:]')"
  fi
  if [[ -n "$NODE_NAME_FLAG" && "$NODE_NAME_FLAG" != "$candidate" ]]; then
    error "--node-name ${NODE_NAME_FLAG}: this host is already the Kubernetes node '${candidate}'. Renaming a node is not supported — drop --node-name, or remove the node and reinstall the host."
  fi
  if [[ ! "$candidate" =~ $K8S_NODE_NAME_RE ]] || (( ${#candidate} > 253 )); then
    error "'${candidate}' is not a valid Kubernetes node name (lowercase letters, digits, '-' and '.'). Pass --node-name <name>."
  fi
  K8S_NODE_NAME="$candidate"
}

# Before k3s first starts: write the pin unless one is already set.
pin_k3s_node_name() {
  if [[ -n "$(k3s_pinned_node_names)" ]]; then
    log "Node name: ${K8S_NODE_NAME} (already pinned in k3s's config)"
    return 0
  fi
  install -d -m 0755 /etc/rancher/k3s/config.yaml.d
  cat > "$K8S_NODE_NAME_DROPIN" <<EOF
# Written by bootstrap.sh (pin_k3s_node_name) and converged on existing nodes
# by host-migration 2026.10.12/0003-pin-k3s-node-name.
#
# This node's Kubernetes name, pinned so k3s never derives it from the
# hostname: a hostname reset at boot would otherwise register the machine as
# a new node beside its own. Renaming a node is not supported — do not edit.
node-name: ${K8S_NODE_NAME}
EOF
  chmod 0644 "$K8S_NODE_NAME_DROPIN"
  log "Node name: ${K8S_NODE_NAME} — pinned in k3s's config; a later hostname change no longer affects the cluster."
}

install_k3s() {
  [[ "$BOOTSTRAP_MODE" == "join" ]] && clear_unfinished_join
  if command -v k3s &>/dev/null; then
    local installed
    # k3s --version output is two lines:
    #   k3s version v1.33.10+k3s1 (52978a7f)
    #   go version go1.24.13
    # Constraining awk to NR==1 prevents the second line from joining
    # the captured value via the command-substitution newline glue,
    # which previously made the comparison below fall through and
    # re-run the installer with potentially-changed --node-ip /
    # --advertise-address flags on existing clusters (broke staging1
    # etcd membership — auto-detect picked NetBird wt0 IP
    # while existing etcd state expected the public IP).
    installed="$(k3s --version | awk 'NR==1 {print $3}')"
    log "k3s already installed: ${installed}"
    if [[ "$installed" == "$K3S_VERSION" ]]; then
      log "Correct version, skipping k3s install."
      return 0
    fi
    log "Upgrading from ${installed} to ${K3S_VERSION}..."
    # Hard-fail when upgrading a pre-etcd (sqlite) cluster. Running the
    # installer with `--cluster-init` against an existing sqlite datastore
    # would trigger a k3s error mid-way through the install, leaving the
    # cluster in a broken state. The only supported migration path is a
    # fresh rebootstrap (back up data, k3s-uninstall.sh, then re-run this
    # script on an empty node). Detection: the snapshots dir is only
    # populated when the datastore is embedded etcd.
    if [[ "$NODE_ROLE" == "server" ]] \
        && [[ -f /var/lib/rancher/k3s/server/db/state.db ]] \
        && [[ ! -d /var/lib/rancher/k3s/server/db/etcd ]]; then
      error "Upgrade blocked: existing cluster uses the sqlite datastore but this script now installs with --cluster-init (embedded etcd). Back up data, run k3s-uninstall.sh, then re-run this script on the empty node. See docs/operations/DISASTER_RECOVERY.md for the supported path."
    fi
  fi

  # Reached only when k3s is absent or being upgraded; absent = a fresh node.
  command -v k3s &>/dev/null || K3S_FRESH_INSTALL=true
  # Until the join finishes, a re-run must know this install is unfinished
  # (clear_unfinished_join) — whatever stops this run: a failure, Ctrl-C, SSH.
  [[ "$BOOTSTRAP_MODE" == "join" && "$K3S_FRESH_INSTALL" == true ]] && marker_set join-in-progress
  JOIN_STARTED_AT="$(date '+%Y-%m-%d %H:%M:%S')"
  if [[ "$NODE_ROLE" == "server" ]]; then
    install_k3s_server
  else
    install_k3s_worker
  fi
  marker_clear join-in-progress
}

# Resolve the host's IP that falls inside CLUSTER_NETWORK_CIDR. Used to
# pin every cross-node k8s flow onto the private underlay (NetBird wt0,
# Hetzner private net, ZeroTier, etc.). Empty CIDR → empty result and
# the caller falls back to public-IP autodetect. Inputs are passed via
# env-vars rather than string-interpolated into the Python source so the
# helper can't be tricked by exotic CIDR values.
# Detect the host's primary public IPv4 — robustly, even when an
# operator VPN (NetBird, Tailscale, Headscale, raw WireGuard,
# OpenVPN, IPsec) is up and may carry a default-route to public
# internet. Returns the first IP that satisfies BOTH:
#   1) Routes to a public address (`ip route get` returns it as src)
#   2) Is NOT bound to a known VPN interface
#
# Excluded interface names cover common mesh/VPN tunnels:
#   wt0           — NetBird
#   tailscale*    — Tailscale (rare to drop their interface but covered)
#   wg*           — wg-quick / Headscale / userspace WireGuard
#   tun*          — OpenVPN tun mode + many corporate VPN clients
#   tap*          — OpenVPN tap mode
#   ipsec*, ppp*, gre*  — legacy VPN options
#   cali*, vxlan.calico, wireguard.cali  — Calico's own interfaces
#                  (defensive — Calico won't be up at the time we
#                  call this in install_k3s_*, but pre-existing
#                  state from a previous install might linger)
#
# Falls back to "first global IPv4 not on a VPN-named interface" if
# `ip route get 1.1.1.1` fails (some hosts block ICMP-style probes).
detect_public_ipv4() {
  local probe_ips=("1.1.1.1" "8.8.8.8" "9.9.9.9")  # tried in order
  local vpn_re='^(wt[0-9]*|tailscale[0-9]*|wg[0-9]*|tun[0-9]*|tap[0-9]*|ipsec[0-9]*|ppp[0-9]*|gre[0-9]*|cali[0-9a-f]+|vxlan\.calico|wireguard\.calico|wireguard\.cali)$'

  # Path A: ask the kernel which IP+iface it would use for a public probe.
  local probe ip_route iface src_ip
  for probe in "${probe_ips[@]}"; do
    ip_route=$(ip -4 -o route get "$probe" 2>/dev/null | head -1) || continue
    [[ -z "$ip_route" ]] && continue
    iface=$(echo "$ip_route" | awk '{
      for (i = 1; i < NF; i++) if ($i == "dev") { print $(i+1); exit }
    }')
    src_ip=$(echo "$ip_route" | awk '{
      for (i = 1; i < NF; i++) if ($i == "src") { print $(i+1); exit }
    }')
    [[ -z "$iface" || -z "$src_ip" ]] && continue
    # Reject if the chosen interface is a known VPN tunnel.
    if [[ "$iface" =~ $vpn_re ]]; then
      continue
    fi
    echo "$src_ip"
    return 0
  done

  # Path B: walk `ip -4 -o addr show` and pick the first GLOBAL-scope
  # IP whose interface ISN'T a known VPN. Filter out RFC1918/CGNAT/
  # link-local — those are cluster-internal/VPN underlays, not public.
  local line addr ifname
  while IFS= read -r line; do
    ifname=$(echo "$line" | awk '{print $2}')
    addr=$(echo "$line" | awk '{print $4}' | cut -d/ -f1)
    [[ -z "$ifname" || -z "$addr" ]] && continue
    if [[ "$ifname" =~ $vpn_re ]]; then continue; fi
    # Skip loopback, link-local 169.254/16, RFC1918, CGNAT 100.64/10.
    case "$addr" in
      127.*|169.254.*|10.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|192.168.*) continue ;;
      100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) continue ;;
    esac
    # Confirm scope global (not host/link).
    if echo "$line" | grep -q "scope global"; then
      echo "$addr"
      return 0
    fi
  done < <(ip -4 -o addr show 2>/dev/null)

  return 1
}

# write_node_external_ip_dropin <public-v4> <global-v6|""> — publish a public-underlay node's
# address as its ExternalIP: the v4, plus the v6 only when it is global, never a ULA.
#
# Every public-underlay node gets it. The Node's ExternalIP is what the platform reads as "this
# node serves the public": ingress-nodes/discovery.ts builds the ingress addresses (and so the
# tenant apex records) from it, and the ingress-external-ips CronJob builds the Traefik Service's
# externalIPs from it. Passing --node-external-ip only when a global v6 existed left every
# IPv4-only (or ULA-v6) node without an ExternalIP, and ingress discovery published only the
# servers installed before that; on lab staging the two servers that joined later never served
# ingress. Calico is unaffected: it autodetects from the InternalIP.
#
# A k3s config drop-in rather than a flag, because host migration 2026.11.2/0001-node-external-ip
# writes the same file, byte for byte, on nodes installed before this: one source for a node's
# ExternalIP whichever way it was installed (test-host-migration-node-external-ip.sh compares the
# two). k3s reads config.yaml.d on every start, the first one included.
NODE_EXTERNAL_IP_DROPIN=/etc/rancher/k3s/config.yaml.d/60-node-external-ip.yaml
write_node_external_ip_dropin() {
  local v4="$1" v6="$2"
  install -d -m 0755 "$(dirname "$NODE_EXTERNAL_IP_DROPIN")"
  {
    printf '# Written by bootstrap.sh and by host-migration 2026.11.2/0001-node-external-ip: the\n'
    printf "# node's public-underlay address, published as its ExternalIP.\n"
    printf 'node-external-ip:\n'
    printf '  - "%s"\n' "$v4"
    if [[ -n "$v6" ]]; then printf '  - "%s"\n' "$v6"; fi
  } > "${NODE_EXTERNAL_IP_DROPIN}.new"
  mv -f "${NODE_EXTERNAL_IP_DROPIN}.new" "$NODE_EXTERNAL_IP_DROPIN"
}

# warn_if_private_external_ipv4 <v4> — a public-underlay node publishes the address it reaches the
# internet from. On a LAN or lab install a private address is exactly what clients use; behind NAT
# it is not, and the node cannot see its NAT address. Say so, and name the setting that fixes it:
# the admin panel's ingress address override always wins over the discovered addresses.
warn_if_private_external_ipv4() {
  case "$1" in
    10.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|192.168.*|100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*)
      warn "ExternalIP ${1} is a private address. If clients reach this node through NAT, set the ingress address in the admin panel (Cluster → Ingress & TLS); it overrides the discovered one." ;;
  esac
}

# Detect THIS server's public IPv6 (best-effort). Returns the address
# on stdout, exit 0; returns nothing + exit 1 if no global-scope v6 is
# bound to a non-VPN interface. Used by select_cluster_issuer() to
# decide whether LE-prod is safe.
detect_public_ipv6() {
  local vpn_re='^(wt[0-9]*|tailscale[0-9]*|wg[0-9]*|tun[0-9]*|tap[0-9]*|ipsec[0-9]*|ppp[0-9]*|gre[0-9]*|cali[0-9a-f]+|vxlan\.calico|wireguard\.calico|wireguard\.cali)$'
  local line addr ifname
  while IFS= read -r line; do
    ifname=$(echo "$line" | awk '{print $2}')
    addr=$(echo "$line" | awk '{print $4}' | cut -d/ -f1)
    [[ -z "$ifname" || -z "$addr" ]] && continue
    [[ "$ifname" =~ $vpn_re ]] && continue
    # Skip loopback ::1, link-local fe80::/10, ULA fc00::/7.
    case "$addr" in
      ::1|fe80*|fc*|fd*) continue ;;
    esac
    if echo "$line" | grep -q "scope global"; then
      echo "$addr"
      return 0
    fi
  done < <(ip -6 -o addr show 2>/dev/null)
  return 1
}

# Prove this node's IPv6 actually ROUTES, not merely that an address is bound.
#
# `ip -6 addr` cannot tell a working global address from a SLAAC/RA address whose
# prefix the provider never routed — they are byte-identical. Since enabling
# dual-stack on the latter bakes an unanswerable AAAA into a cluster that can
# only be undone by re-bootstrapping, `auto` demands proof.
#
# Two independent targets so one operator-blocked destination is not mistaken for
# broken IPv6, and TCP (not ICMP) because ICMPv6 egress is filtered on plenty of
# providers while TCP/443 works. Short timeouts: this runs in preflight and must
# not add meaningful install latency. Returns 0 on the first success.
probe_ipv6_egress() {
  local target
  for target in "${IPV6_PROBE_TARGETS[@]}"; do
    if curl -6 -sSk --max-time "${IPV6_PROBE_TIMEOUT}" -o /dev/null "https://${target}" 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

# Hold the install until the operator acknowledges, so a warning that matters is
# not scrolled past in a 20-minute log.
#
# Only holds on a real TTY. bootstrap runs non-interactively in three ways that
# would otherwise HANG FOREVER: `--remote` (which base64s args and re-execs, and
# whose own path READS STDIN for REMOTE_ENV_B64), CI, and the VM integration
# harness. A prompt that blocks those is worse than no prompt, so non-TTY prints
# the warning and continues — the message is still on the record.
hold_for_operator() {
  local msg="$1"
  if [[ "$ASSUME_YES" == true ]]; then
    log "  (--yes given — continuing without holding)"
    return 0
  fi
  if [[ ! -t 0 ]]; then
    log "  (non-interactive: not holding. Re-run on a TTY to be prompted, or pass --no-dual-stack/--dual-stack to be explicit.)"
    return 0
  fi
  printf '\n  %s\n  Press ENTER to continue anyway, or Ctrl-C to abort and fix it first: ' "$msg" >&2
  # shellcheck disable=SC2034
  local _ack; IFS= read -r _ack || true
  printf '\n' >&2
}

# Resolve DUAL_STACK=auto into a hard true/false. Called from preflight BEFORE
# the CIDR validation below, so an auto-resolved `true` gets the same checks as
# an explicit --dual-stack.
resolve_dual_stack() {
  [[ "$DUAL_STACK" != auto ]] && return 0

  # Dual-stack is a CLUSTER-WIDE property fixed by the first server's
  # --cluster-cidr/--service-cidr. A joining node cannot change it and must
  # MATCH it: registering a family the cluster doesn't have (or omitting one it
  # does) breaks kubelet registration either way.
  #
  # A joining node also cannot discover the cluster's families before it joins —
  # it holds a join token, not a kubeconfig. So `auto` deliberately refuses to
  # guess here and keeps the historical IPv4-only default; matching a dual-stack
  # cluster requires an explicit --dual-stack from the operator, who knows what
  # they built. Auto-detection applies ONLY to the first server, which is where
  # the decision actually belongs.
  #
  # Found the hard way: staging's worker has routable global IPv6 while the
  # cluster is IPv4-only (cluster-cidr=10.42.0.0/16). Auto-enabling on host
  # capability alone would have handed k3s-agent `--node-ip=<v4>,<v6>` against a
  # single-family cluster.
  if [[ -n "$K3S_SERVER_IP" || -n "$K3S_TOKEN" || "$NODE_ROLE" == "worker" ]]; then
    DUAL_STACK=false
    if detect_public_ipv6 >/dev/null 2>&1; then
      log "  dual-stack: not auto-decided on a JOIN — it is fixed cluster-wide by the first server."
      log "             This host has global IPv6, but the cluster's address families are already set."
      log "             Pass --dual-stack ONLY if this cluster was bootstrapped dual-stack."
    fi
    return 0
  fi

  if ! detect_public_ipv6 >/dev/null 2>&1; then
    # No global v6 at all (a ULA-only host included): IPv4-only, silently. This
    # is the ordinary case and needs no ceremony.
    DUAL_STACK=false
    return 0
  fi

  local v6; v6=$(detect_public_ipv6 2>/dev/null || echo "")
  if probe_ipv6_egress; then
    DUAL_STACK=true
    log "  dual-stack: AUTO-ENABLED — global IPv6 ${v6} is routable (pass --no-dual-stack to install IPv4-only)"
    return 0
  fi

  # The dangerous case, and the reason auto is probe-gated: an address is bound
  # but nothing answers through it. Install IPv4-only and make the operator look.
  DUAL_STACK=false
  warn "global IPv6 ${v6} is bound to this host but is NOT ROUTABLE (no IPv6 egress to ${IPV6_PROBE_TARGETS[0]} or ${IPV6_PROBE_TARGETS[1]})."
  warn "  Installing IPv4-ONLY. Publishing an AAAA that nothing answers on would break IPv6-only clients outright and add a connect timeout for every dual-stack client."
  warn "  Cluster CIDRs cannot be changed later without re-bootstrapping, so this is the moment to fix it."
  hold_for_operator "Fix IPv6 routing now and re-run to get dual-stack, or continue IPv4-only."
}

# Detect the IPv6 address to hand k3s as this node's v6 --node-ip.
#
# Deliberately NOT detect_public_ipv6(): that one exists to answer "can Let's
# Encrypt reach us over v6", so it correctly rejects ULA. Here a ULA address is
# perfectly usable — a private or lab dual-stack cluster is a valid deployment,
# and the VM integration tier runs on a ULA network. Preference order is
# global-scope first, ULA second, so a node with both pins the routable one.
#
# Prints the address, exit 0. Prints nothing, exit 1 when the node has no usable
# v6 at all.
detect_node_ipv6() {
  # detect_node_ipv6 [global-only]
  #
  # Default: prefer a globally-routable address, fall back to a ULA (fc00::/7).
  # That is right for --node-ip, where a ULA is a perfectly good cluster
  # underlay (it mirrors the IPv4 10.x model).
  #
  # `global-only`: refuse the ULA fallback. Used for --node-external-ip, which
  # is what the Node object PUBLISHES as reachable-from-outside — the
  # ingress-external-ips reconciler copies it onto the Traefik Service and the
  # panel shows it as the node's public address. Announcing a ULA there sends
  # clients to an address that is unroutable off-link.
  local mode="${1:-prefer-global}"
  local vpn_re='^(wt[0-9]*|tailscale[0-9]*|wg[0-9]*|tun[0-9]*|tap[0-9]*|ipsec[0-9]*|ppp[0-9]*|gre[0-9]*|cali[0-9a-f]+|vxlan\.calico|wireguard\.calico|wireguard\.cali)$'
  local line addr ifname global_hit="" ula_hit=""
  while IFS= read -r line; do
    ifname=$(echo "$line" | awk '{print $2}')
    addr=$(echo "$line" | awk '{print $4}' | cut -d/ -f1)
    [[ -z "$ifname" || -z "$addr" ]] && continue
    [[ "$ifname" =~ $vpn_re ]] && continue
    # Loopback and link-local are never node IPs.
    case "$addr" in
      ::1|fe80*) continue ;;
    esac
    echo "$line" | grep -q "scope global" || continue
    case "$addr" in
      fc*|fd*) [[ -z "$ula_hit" ]] && ula_hit="$addr" ;;
      *)       [[ -z "$global_hit" ]] && global_hit="$addr" ;;
    esac
  done < <(ip -6 -o addr show 2>/dev/null)

  if [[ -n "$global_hit" ]]; then echo "$global_hit"; return 0; fi
  [[ "$mode" == "global-only" ]] && return 1
  if [[ -n "$ula_hit" ]];    then echo "$ula_hit";    return 0; fi
  return 1
}

# Choose between LE production and LE staging based on whether the
# operator-supplied --domain actually resolves (via public DNS) to
# THIS server. Auto-promotion logic:
#
#   1. If --cluster-issuer was explicitly passed, honour it verbatim.
#   2. If --env dev, return local-ca-issuer (no public ACME).
#   3. Resolve the apex's A record (IPv4). Must include our own
#      public IPv4. If not — fall back to LE staging because LE prod
#      will fail the HTTP-01 challenge anyway, and repeated failures
#      burn our prod rate-limit quota.
#   4. If the operator's box has a global-scope IPv6 bound, the apex's
#      AAAA record (if any) MUST also include it. Mismatch → LE staging.
#      Apex without AAAA at all is acceptable (v4-only deployment).
#   5. All checks pass → letsencrypt-prod-http01.
#
# Stdout: the chosen ClusterIssuer name.
# Always returns 0 — falls back to LE staging on any check failure so a
# typo'd --domain never bricks bootstrap.
select_cluster_issuer() {
  # IMPORTANT: this function is captured via $(select_cluster_issuer ...),
  # so its STDOUT must be ONLY the issuer name (or empty on caller-side
  # failure). Diagnostic `log` calls MUST go to stderr, otherwise the
  # caller's $ expansion collects " select_cluster_issuer:
  # DNS check PASSED ...\nletsencrypt-prod-http01" as a multi-line string,
  # which then poisons both the platform-cluster-config ConfigMap and the
  # envsubst pipeline (the YAML render becomes "name: \n…" → kubectl apply
  # fails with "did not find expected key"). Caught on testing.example.test
  # fresh bootstrap.
  local domain="$1" env="$2"
  # 0. --acme-server: the custom ACME issuer signs EVERYTHING (its whole point is a private
  #    apex real LE can't validate). Prefer the ACME_SERVER var, but ALSO detect the
  #    acme-custom-http01 ClusterIssuer directly: ACME_SERVER has been observed EMPTY in the
  #    platform-apply phase even though the cert-manager phase of the SAME run created the
  # issuer (VM tier: platform-config rendered issuer=local-ca-issuer AND the
  #    reconciler cert-issuer override was skipped, so platform-ingress stuck on LE → rc=60
  #    at the smoke gate). The ClusterIssuer is a persistent cluster resource created in
  #    install_cert_manager (before every select_cluster_issuer call site), so its existence
  #    is a reliable signal that survives whatever loses the shell var. Backward-compatible:
  #    when no custom issuer exists (or no cluster/kubectl yet), the check is simply false.
  if [[ -n "${ACME_SERVER:-}" ]] || kctl get clusterissuer acme-custom-http01 >/dev/null 2>&1; then
    echo "acme-custom-http01"
    return 0
  fi
  # 1. Explicit override
  if [[ -n "${CLUSTER_ISSUER_NAME:-}" ]]; then
    echo "$CLUSTER_ISSUER_NAME"
    return 0
  fi
  # 2. dev/local — ONLY when that ClusterIssuer actually exists on the cluster.
  #
  # `local-ca-issuer` was shipped by the local DinD overlay alone (since
  # removed); k8s/base/cert-manager ships only the Let's Encrypt issuers,
  # and the development overlay adds none. So returning it unconditionally for
  # `--env dev` pinned every Certificate on a real DEV cluster to an issuer that
  # does not exist, and none of them could ever be issued.
  #
  # This was masked for as long as platform-config carried a hardcoded
  # `letsencrypt-prod-http01`: the literal won, the certs issued, and the bogus
  # value sat unused in platform-cluster-config. Once platform-config started
  # honouring ${CLUSTER_ISSUER_NAME} the mismatch became load-bearing — caught
  # on a fresh --env dev bootstrap of testing.<apex>, where all 6
  # platform Certificates sat Ready=False against a missing issuer.
  #
  # Same existence-probe idiom as the acme-custom-http01 check above. A dev
  # cluster that really does ship the local CA still gets it; one that does not
  # falls through to the DNS-vs-server alignment below and lands on a Let's
  # Encrypt issuer it can actually use.
  if [[ "$env" == "dev" ]] && kctl get clusterissuer local-ca-issuer >/dev/null 2>&1; then
    echo "local-ca-issuer"
    return 0
  fi
  # 3+4. DNS-vs-server alignment
  if ! command -v dig >/dev/null 2>&1 && ! command -v getent >/dev/null 2>&1; then
    # No resolver tool available — be conservative
    log "select_cluster_issuer: neither dig nor getent available; defaulting to LE-staging" >&2
    echo "letsencrypt-staging-http01"
    return 0
  fi

  local server_v4 server_v6 apex_a apex_aaaa
  server_v4=$(detect_public_ipv4 2>/dev/null || echo "")
  server_v6=$(detect_public_ipv6 2>/dev/null || echo "")
  if [[ -z "$server_v4" ]]; then
    log "select_cluster_issuer: no public IPv4 on server; LE-staging (prod requires reachable server)" >&2
    echo "letsencrypt-staging-http01"
    return 0
  fi

  # Resolve apex A records — use public DNS not the host's resolver
  # (an /etc/hosts override on the bootstrap target would lie to us).
  if command -v dig >/dev/null 2>&1; then
    apex_a=$(dig +short +time=3 +tries=2 @1.1.1.1 A "$domain" 2>/dev/null | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | sort -u || echo "")
    apex_aaaa=$(dig +short +time=3 +tries=2 @1.1.1.1 AAAA "$domain" 2>/dev/null | grep -E ':' | sort -u || echo "")
  else
    apex_a=$(getent ahostsv4 "$domain" 2>/dev/null | awk '{print $1}' | sort -u || echo "")
    apex_aaaa=$(getent ahostsv6 "$domain" 2>/dev/null | awk '{print $1}' | sort -u || echo "")
  fi

  if [[ -z "$apex_a" ]]; then
    log "select_cluster_issuer: apex ${domain} does not resolve (no A); LE-staging" >&2
    echo "letsencrypt-staging-http01"
    return 0
  fi

  # A record must include our server IPv4
  if ! echo "$apex_a" | grep -qFx "$server_v4"; then
    log "select_cluster_issuer: apex ${domain} resolves to [$(echo "$apex_a" | tr '\n' ',' | sed 's/,$//')] but server is ${server_v4} → LE-staging" >&2
    echo "letsencrypt-staging-http01"
    return 0
  fi

  # If server has a v6 AND apex has AAAA, they must match too. Apex
  # without AAAA is fine (v4-only deployment is supported).
  if [[ -n "$server_v6" && -n "$apex_aaaa" ]]; then
    if ! echo "$apex_aaaa" | grep -qFx "$server_v6"; then
      log "select_cluster_issuer: apex ${domain} AAAA [$(echo "$apex_aaaa" | tr '\n' ',' | sed 's/,$//')] but server is ${server_v6} → LE-staging" >&2
      echo "letsencrypt-staging-http01"
      return 0
    fi
    log "select_cluster_issuer: DNS check PASSED — apex ${domain} resolves to ${server_v4} + ${server_v6} → LE-prod" >&2
  else
    log "select_cluster_issuer: DNS check PASSED — apex ${domain} A=${server_v4}, AAAA=${apex_aaaa:-<none>} → LE-prod" >&2
  fi

  echo "letsencrypt-prod-http01"
  return 0
}

# Auto-detect a NetBird/Tailscale mesh interface and its CIDR. Both
# default to the CGNAT range 100.64.0.0/10. Returns the CIDR on stdout
# and 0 on success; returns 1 (no output) when no recognised mesh
# interface is up. Called by configure_firewall when CLUSTER_NETWORK_CIDR
# is unset, so operators don't have to repeat the flag when their host
# already has wt0 / tailscale0 up.
detect_mesh_v4_cidr() {
  local ifname
  for ifname in wt0 tailscale0; do
    if ip -4 -o addr show "$ifname" 2>/dev/null \
         | grep -qE 'inet 100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.'; then
      echo "100.64.0.0/10"
      return 0
    fi
  done
  return 1
}

# Auto-detect IPv6 CIDR from a mesh interface. Reads the announced
# route prefix off the interface (NetBird advertises a ULA range,
# Tailscale advertises 'fd7a:115c:a1e0::/48'); the per-interface
# address itself is /128 host route on both, which would be useless
# as a peer-allow CIDR. Falls back to the host's /64 only when no
# scoped route is announced — better than nothing on bare deployments.
detect_mesh_v6_cidr() {
  local ifname route_prefix addr
  for ifname in wt0 tailscale0; do
    # Skip interfaces that don't exist.
    ip link show "$ifname" >/dev/null 2>&1 || continue

    # Prefer the route-announced prefix — the actual peer-reachable range.
    route_prefix=$(ip -6 route show dev "$ifname" scope global 2>/dev/null \
                     | awk 'NR==1 && $1 ~ /^[0-9a-fA-F:]+\/[0-9]+$/ {print $1; exit}')
    if [[ -n "$route_prefix" ]]; then
      echo "$route_prefix"
      return 0
    fi

    # Fallback: derive a /64 from the interface's first scope-global
    # address. May be wrong for wider meshes; operator can override.
    addr=$(ip -6 -o addr show "$ifname" scope global 2>/dev/null \
             | awk '/inet6/ {print $4; exit}')
    if [[ -n "$addr" ]]; then
      python3 -c "import ipaddress, sys
try:
    n = ipaddress.ip_interface(sys.argv[1])
    print(ipaddress.ip_network(f'{n.network.network_address}/64', strict=False))
except Exception:
    sys.exit(1)" "$addr" 2>/dev/null && return 0
    fi
  done
  return 1
}

# This node's primary IPv4 used to reach the public internet (default
# route's source). In set mode, this IP is what every other peer in the
# cluster needs to allow. Empty when no v4 default route — bare metal
# without IPv4 is unsupported.
detect_local_ipv4() {
  ip -4 route get 1.1.1.1 2>/dev/null \
    | awk '/src/ {for (i=1;i<=NF;i++) if ($i=="src") { print $(i+1); exit }}'
}

# This node's primary global IPv6, derived the same way as
# detect_local_ipv4. Empty when no v6 default route — that's fine,
# v6 control-plane simply isn't seeded.
detect_local_ipv6() {
  ip -6 route get 2001:4860:4860::8888 2>/dev/null \
    | awk '/src/ {for (i=1;i<=NF;i++) if ($i=="src") { print $(i+1); exit }}'
}

resolve_cluster_network_ip() {
  # Resolves the host IP inside the node-ip PIN CIDR (explicit flag only).
  if [[ -z "$NODEIP_PIN_CIDR" ]]; then
    echo ""
    return 0
  fi
  if ! command -v ip &>/dev/null; then
    error "resolve_cluster_network_ip: 'ip' command missing — install iproute2 first."
  fi
  # `ip -4 -o addr show` returns "iface inet a.b.c.d/n …" lines. Filter
  # to those whose subnet (a.b.c.d/n) matches CLUSTER_NETWORK_CIDR via
  # python's ipaddress for portability across nft/awk/bash CIDR math.
  local ip_output
  ip_output=$(ip -4 -o addr show | awk '{print $4}')
  CLUSTER_NETWORK_CIDR="$NODEIP_PIN_CIDR" python3 - "$ip_output" <<'PYEOF'
import ipaddress, os, sys
target = ipaddress.ip_network(os.environ['CLUSTER_NETWORK_CIDR'], strict=False)
for line in sys.argv[1].splitlines():
    line = line.strip()
    if not line:
        continue
    try:
        addr = ipaddress.ip_interface(line).ip
        if addr in target:
            print(addr)
            sys.exit(0)
    except ValueError:
        pass
PYEOF
}

# IPv6 sibling of resolve_cluster_network_ip — resolves this host's address
# inside NODEIP_PIN_CIDR_V6. Used only when --dual-stack is combined with a
# pinned (mesh/private) underlay, where the v6 node-ip MUST come from the same
# underlay as the v4 one; see install_k3s_server for why.
resolve_cluster_network_ipv6() {
  if [[ -z "${NODEIP_PIN_CIDR_V6:-}" ]]; then
    echo ""
    return 0
  fi
  if ! command -v ip &>/dev/null; then
    error "resolve_cluster_network_ipv6: 'ip' command missing — install iproute2 first."
  fi
  local ip_output
  ip_output=$(ip -6 -o addr show | awk '{print $4}')
  CLUSTER_NETWORK_CIDR_V6="$NODEIP_PIN_CIDR_V6" python3 - "$ip_output" <<'PYEOF'
import ipaddress, os, sys
target = ipaddress.ip_network(os.environ['CLUSTER_NETWORK_CIDR_V6'], strict=False)
for line in sys.argv[1].splitlines():
    line = line.strip()
    if not line:
        continue
    try:
        addr = ipaddress.ip_interface(line).ip
        if addr in target:
            print(addr)
            sys.exit(0)
    except ValueError:
        pass
PYEOF
}

# Find a usable IPv6 on the SAME interface that carries a given IPv4 address.
#
# "Same link" is the real invariant behind the pinned-underlay rule: an address
# on the same NIC as the pinned v4 rides the same network, so using it cannot
# leak pod traffic onto a different path. Prefers global over ULA, same as
# detect_node_ipv6. Prints the address / exit 0, or nothing / exit 1.
resolve_same_link_ipv6() {
  local v4="$1" iface line addr global_hit="" ula_hit=""
  [[ -z "$v4" ]] && return 1
  iface=$(ip -4 -o addr show 2>/dev/null | awk -v a="$v4" '$4 ~ "^"a"/" {print $2; exit}')
  [[ -z "$iface" ]] && return 1
  while IFS= read -r line; do
    addr=$(echo "$line" | awk '{print $4}' | cut -d/ -f1)
    [[ -z "$addr" ]] && continue
    case "$addr" in
      ::1|fe80*) continue ;;
    esac
    echo "$line" | grep -q "scope global" || continue
    case "$addr" in
      fc*|fd*) [[ -z "$ula_hit" ]] && ula_hit="$addr" ;;
      *)       [[ -z "$global_hit" ]] && global_hit="$addr" ;;
    esac
  done < <(ip -6 -o addr show dev "$iface" 2>/dev/null)
  if [[ -n "$global_hit" ]]; then echo "$global_hit"; return 0; fi
  if [[ -n "$ula_hit" ]];    then echo "$ula_hit";    return 0; fi
  return 1
}

# Resolve the v6 --node-ip for a dual-stack install, honouring the underlay.
#
# Pinned (mesh/private) underlay: the v6 must ride the SAME network as the
# pinned v4, otherwise pod and etcd traffic split — v4 inside the tunnel, v6
# straight over the public internet — which is both a security regression and
# an asymmetry the operator never asked for. Two ways to satisfy that, in
# order:
#   1. --cluster-network-cidr-v6 resolves → the operator declared the range.
#   2. The interface holding the pinned v4 also holds a v6 → same link by
#      construction, no declaration needed. This is the common single-NIC case
#      (and how the VM integration tier runs: one virtio NIC carrying both the
#      per-run NAT v4 and its ULA v6).
# Only when NEITHER holds do we refuse — requiring the flag outright would have
# rejected a node whose v6 was provably on the right link, which is what the
# first dual-stack VM run hit.
#
# Public underlay: any usable node v6 is correct by definition.
resolve_dual_stack_node_ipv6() {
  if [[ -n "$NODEIP_PIN_CIDR" ]]; then
    local mesh_v6=""
    mesh_v6=$(resolve_cluster_network_ipv6)
    if [[ -z "$mesh_v6" ]]; then
      local pinned_v4=""
      pinned_v4=$(resolve_cluster_network_ip)
      mesh_v6=$(resolve_same_link_ipv6 "$pinned_v4" || true)
    fi
    if [[ -z "$mesh_v6" ]]; then
      error "--dual-stack with a pinned underlay needs an IPv6 address on the underlay itself, but none was found${NODEIP_PIN_CIDR_V6:+ in ${NODEIP_PIN_CIDR_V6}} and the interface holding the pinned IPv4 has no IPv6 either. Pass --cluster-network-cidr-v6 <cidr> matching the underlay's v6 range, bring IPv6 up on that interface, or drop --dual-stack. Refusing to fall back to an IPv6 on a different link, which would send pod traffic outside the underlay."
    fi
    echo "$mesh_v6"
    return 0
  fi
  detect_node_ipv6
}

# Pre-flight: when joining an existing cluster, refuse if the chosen
# advertise-IP isn't in the same CIDR as the existing cluster's peers.
# Catches "server-2 forgot the flag" → mixed public/private etcd.
validate_cluster_network_membership() {
  # Only meaningful when node-ip pinning is in force (explicit flag).
  if [[ -z "$NODEIP_PIN_CIDR" ]]; then
    return 0
  fi
  if [[ -z "$K3S_SERVER_IP" ]]; then
    return 0  # First-server bootstrap; nothing to validate against.
  fi
  CLUSTER_NETWORK_CIDR="$NODEIP_PIN_CIDR" K3S_SERVER_IP="$K3S_SERVER_IP" python3 - <<'PYEOF'
import ipaddress, os, sys
cidr_s = os.environ['CLUSTER_NETWORK_CIDR']
peer_s = os.environ['K3S_SERVER_IP']
cidr = ipaddress.ip_network(cidr_s, strict=False)
peer = ipaddress.ip_address(peer_s)
if peer not in cidr:
    print(f"--server {peer_s} is not inside --cluster-network-cidr {cidr_s}.", file=sys.stderr)
    print("  When the existing cluster is private-network-pinned, --server must be the control-plane's IP within that CIDR (e.g. its NetBird wt0 IP), not its public IP.", file=sys.stderr)
    sys.exit(1)
PYEOF
}

install_k3s_server() {
  log "Installing k3s ${K3S_VERSION} (server)..."
  # Collect all host IPs for TLS SAN (IPv4 + IPv6)
  local tls_sans=""
  for ip in $(hostname -I); do
    tls_sans="${tls_sans} --tls-san=${ip}"
  done

  # M8: joining vs bootstrapping the cluster.
  #   - If --server + --token were passed, this node joins an
  #     existing etcd cluster (uses `server --server <url>` instead
  #     of `--cluster-init`). Use this to grow 1 → 3 → 5 servers.
  #   - Otherwise the first server bootstraps the cluster with
  #     `--cluster-init` (embedded etcd). Same config applies in
  #     both cases; cluster-init just differs by wiring.
  #
  # --cluster-init switches k3s from sqlite datastore to embedded
  # etcd. That:
  #   (1) enables `k3s etcd-snapshot` + populates /var/lib/rancher/k3s/
  #       server/db/snapshots/, which the platform-etcd-snapshot-upload
  #       CronJob hostPath-mounts for DR backups.
  #   (2) makes the cluster HA-ready — additional server nodes can join
  #       later without a reinstall (would require --server + --token).
  #   (3) costs ~50-200 MB RAM for the embedded etcd vs sqlite. Worth it
  #       for production-aligned topology + DR tooling compatibility.
  #
  # One-way: removing --cluster-init on a re-run requires a full cluster
  # rebuild. Existing pre-etcd clusters must rebootstrap to migrate.
  local init_or_join
  if [[ -n "$K3S_SERVER_IP" && -n "$K3S_TOKEN" ]]; then
    log "  joining existing cluster at ${K3S_SERVER_IP}..."
    # The token rides in K3S_TOKEN (env) — the installer writes it to the
    # root-only k3s.service.env. As a `--token=` argument it landed in the
    # world-readable unit file and every `ps` listing (seen on production).
    init_or_join="--server=https://${K3S_SERVER_IP}:6443"
  else
    log "  bootstrapping new cluster (--cluster-init)..."
    init_or_join="--cluster-init"
  fi

  # M12: private-network underlay. When --cluster-network-cidr is set,
  # pin etcd peer / apiserver / kubelet onto the host's IP from that
  # CIDR. The public IP becomes --node-external-ip (announced to peers
  # but not used for bind). Refuses asymmetric joins via the pre-flight
  # check above.
  #
  # k3s requires --node-ip and --cluster-cidr share IP versions: an
  # IPv4-only --node-ip with dual-stack --cluster-cidr is fatal. So
  # when the underlay is IPv4-only (NetBird CGNAT, Tailscale, most
  # provider private nets), we drop IPv6 from cluster/service CIDRs.
  # Pin --node-ip explicitly. k3s's auto-detect picks the first IP
  # it finds — that may be a NetBird/Tailscale/etc wt0 IP if such a
  # mesh is up at install time, which is wrong for the cluster
  # underlay if we want pod traffic to flow over public/private
  # network rather than nested in a third-party VPN.
  # Cluster CIDRs are IPv4-only unless --dual-stack was passed. The
  # constraint that made single-stack the default still holds: k3s
  # requires --node-ip and --cluster-cidr to carry the SAME families,
  # so a dual-stack cluster-cidr with an IPv4-only --node-ip is fatal
  # and fails worker join. --dual-stack therefore appends the v6 CIDRs
  # AND a v6 --node-ip together, never one without the other, and the
  # arg validator has already refused the flag on a node with no v6.
  local node_pin=""
  local cluster_cidr_arg service_cidr_arg
  read -r cluster_cidr_arg service_cidr_arg <<<"$(cluster_cidr_args)"
  local node_ipv6="" node_public_ipv6=""
  if [[ "$DUAL_STACK" == true ]]; then
    node_ipv6=$(resolve_dual_stack_node_ipv6) || exit 1
    # Separate address for --node-external-ip: PUBLISHED as the node's
    # externally-reachable v6, so a ULA never qualifies. Empty is the normal,
    # correct outcome on a ULA-only host (the VM tier) — the cluster is still
    # dual-stack internally, it just has no global v6 to announce.
    node_public_ipv6=$(detect_node_ipv6 global-only || true)
    log "  dual-stack: pod=${cluster_cidr_arg} svc=${service_cidr_arg} node-v6=${node_ipv6} external-v6=${node_public_ipv6:-<none, no global v6 on this host>}"
    tls_sans="${tls_sans} --tls-san=${node_ipv6}"
  fi
  if [[ -n "$NODEIP_PIN_CIDR" ]]; then
    # Private-underlay mode: pin to the host's IP inside the CIDR.
    # Reached only via an EXPLICIT --cluster-network-cidr (mesh auto-
    # detect whitelists the firewall but does NOT pin node-ip).
    local private_ip public_ip
    private_ip=$(resolve_cluster_network_ip)
    if [[ -z "$private_ip" ]]; then
      error "No host IP found inside --cluster-network-cidr ${NODEIP_PIN_CIDR}. If using NetBird/Tailscale/etc, bring the overlay up first (or pass --netbird-management-url + --netbird-setup-key)."
    fi
    public_ip=$(hostname -I | awk '{print $1}')
    log "  private-network mode: --node-ip=${private_ip} --node-external-ip=${public_ip} --advertise-address=${private_ip}"
    # --advertise-address / --bind-address stay IPv4: they steer the apiserver
    # and etcd peer endpoints, which the mesh carries over v4. Only --node-ip
    # gains the second family, which is what kubelet needs to register a
    # dual-stack Node.
    node_pin="--node-ip=${private_ip}${node_ipv6:+,${node_ipv6}} --node-external-ip=${public_ip}${node_public_ipv6:+,${node_public_ipv6}} --advertise-address=${private_ip} --bind-address=0.0.0.0"
    tls_sans="${tls_sans} --tls-san=${private_ip}"
  else
    # Public-underlay mode: pin to the host's primary public IPv4.
    # detect_public_ipv4() filters out known VPN tunnel interfaces
    # (wt0, tailscale*, wg*, tun*, etc) so an operator's VPN doesn't
    # accidentally end up as the cluster underlay even if it carries
    # a route to public IPs.
    local public_ip
    public_ip=$(detect_public_ipv4)
    if [[ -z "$public_ip" ]]; then
      error "Could not detect a non-VPN public IPv4 address. Set --cluster-network-cidr <CIDR> to pin the underlay manually."
    fi
    log "  public-underlay mode: --node-ip=${public_ip}, ExternalIP ${public_ip}${node_public_ipv6:+,${node_public_ipv6}}"
    node_pin="--node-ip=${public_ip}${node_ipv6:+,${node_ipv6}} --advertise-address=${public_ip}"
    # Both families when the host has a global v6: ingress-external-ips copies
    # ExternalIP onto the Traefik Service, so a v4-only list there would leave a
    # dual-stack cluster's ingress v4-only.
    write_node_external_ip_dropin "$public_ip" "$node_public_ipv6"
    warn_if_private_external_ipv4 "$public_ip"
    tls_sans="${tls_sans} --tls-san=${public_ip}"
  fi

  # Joining-server installs depend on the existing cluster peer's
  # firewall allowing the new node's IP on :6443. Without that
  # pre-enrollment, k3s.service first-start fails with
  # "Get cacerts: context deadline exceeded" → curl|sh exits non-zero
  # → bootstrap under `set -e` dies before Phase 3 runs. systemd
  # auto-retries k3s.service every 5s and will eventually succeed
  # once peer-firewall is opened, so we ABSORB the curl|sh failure
  # on join paths and let the extended poll loop below pick up.
  #
  # First-server (--cluster-init) doesn't have this race — no peer
  # to gate-keep — so curl|sh failure there is fatal as before.
  local is_joining_server=false
  if [[ -n "$K3S_SERVER_IP" && -n "$K3S_TOKEN" ]]; then
    is_joining_server=true
  fi

  local install_rc=0 k3s_installer=""
  # shellcheck disable=SC2086
  if [[ "$is_joining_server" == true ]]; then
    set +e
    assert_k3s_installer_pin
    k3s_installer="$(fetch_verified_script "$(k3s_installer_url)" "$K3S_INSTALLER_SHA256" k3s)" || exit 1
    # A zero-byte payload would be piped into `sh`, which succeeds and installs
    # NOTHING — a failed fetch must never look like a clean install.
    [[ -n "$k3s_installer" ]] || { printf 'ERROR: empty k3s installer payload — refusing to execute.\n' >&2; exit 1; }
    printf '%s' "$k3s_installer" | \
      INSTALL_K3S_VERSION="$K3S_VERSION" \
      INSTALL_K3S_EXEC="server" \
      K3S_TOKEN="$K3S_TOKEN" \
      sh -s - \
        ${init_or_join} \
        ${node_pin} \
        --flannel-backend=none \
        --disable-network-policy \
        --disable=traefik \
        --disable=servicelb \
        --write-kubeconfig-mode=600 \
        --cluster-cidr=${cluster_cidr_arg} \
        --service-cidr=${service_cidr_arg} \
        --kubelet-arg=image-gc-high-threshold=70 \
        --kubelet-arg=image-gc-low-threshold=60 \
        --kubelet-arg=minimum-image-ttl-duration=60m \
        ${tls_sans}
    install_rc=$?
    set -e
    if [[ $install_rc -ne 0 ]]; then
      # Nothing to wait for when the installer never got k3s onto the host (a
      # download failure, or Ctrl-C — the installer catches the first one).
      command -v k3s &>/dev/null || fail_join "the k3s installer stopped before k3s was installed (rc=${install_rc})"
      # The preflight already proved the target answers and accepts the token, so
      # this is not "peers have not pre-enrolled you" — show what k3s says.
      log "  k3s has not finished starting yet (rc=${install_rc}); systemd retries every ~5 s."
      log "  Latest k3s errors on this host:"
      k3s_journal_errors k3s 5 | sed 's/^/    /'
      log "  Waiting up to 600 seconds (10 min). Ctrl-C is safe: re-running the same command"
      log "  first cleans up this unfinished join."
    fi
  else
    assert_k3s_installer_pin
    k3s_installer="$(fetch_verified_script "$(k3s_installer_url)" "$K3S_INSTALLER_SHA256" k3s)" || exit 1
    # A zero-byte payload would be piped into `sh`, which succeeds and installs
    # NOTHING — a failed fetch must never look like a clean install.
    [[ -n "$k3s_installer" ]] || { printf 'ERROR: empty k3s installer payload — refusing to execute.\n' >&2; exit 1; }
    printf '%s' "$k3s_installer" | \
      INSTALL_K3S_VERSION="$K3S_VERSION" \
      INSTALL_K3S_EXEC="server" \
      sh -s - \
        ${init_or_join} \
        ${node_pin} \
        --flannel-backend=none \
        --disable-network-policy \
        --disable=traefik \
        --disable=servicelb \
        --write-kubeconfig-mode=600 \
        --cluster-cidr=${cluster_cidr_arg} \
        --service-cidr=${service_cidr_arg} \
        --kubelet-arg=image-gc-high-threshold=70 \
        --kubelet-arg=image-gc-low-threshold=60 \
        --kubelet-arg=minimum-image-ttl-duration=60m \
        ${tls_sans}
  fi

  # Wait window: 120s on first-server (cluster-init is local + fast),
  # 600s on join paths (systemd retries every 5s; need at least
  # several attempts to absorb the peer-firewall gating window).
  local poll_attempts=60
  if [[ "$is_joining_server" == true ]]; then
    poll_attempts=300  # 300 × 2s = 600s
  fi
  log "Waiting for k3s API server (up to $((poll_attempts * 2))s)..."
  local _attempt
  for _attempt in $(seq 1 "$poll_attempts"); do
    if kubectl --kubeconfig="$KUBECONFIG" get nodes &>/dev/null; then
      log "k3s API server is ready."
      return 0
    fi
    # Every minute of a join wait, say what k3s is stuck on instead of going quiet.
    if [[ "$is_joining_server" == true ]] && (( _attempt % 30 == 0 )); then
      log "  still waiting ($((_attempt * 2))s) — latest k3s problem: $(k3s_journal_errors k3s 1 | tail -1)"
      (( _attempt % 150 == 0 )) && join_stuck_hint k3s
    fi
    sleep 2
  done
  if [[ "$is_joining_server" == true ]]; then
    fail_join "k3s did not join the cluster within $((poll_attempts * 2)) seconds"
  fi
  error "k3s API server did not become ready within $((poll_attempts * 2)) seconds. journalctl -u k3s -n 50 for details."
}

# k3s_journal_errors <unit> <n> — the last <n> distinct problems a k3s unit
# logged during this attempt, one short line each ("message: error (×count)"):
# warnings and errors from k3s's logfmt, etcd's JSON and klog lines, plus k3s's
# "Failed …" messages, which it logs at info level. k3s logs never carry the
# token. Prints nothing on a host without journald.
k3s_journal_errors() {
  local since=()
  # Only this attempt's lines: a host that failed before still has the old ones.
  [[ -n "${JOIN_STARTED_AT:-}" ]] && since=(--since "$JOIN_STARTED_AT")
  journalctl -u "$1" --no-pager -o cat -n 3000 ${since[@]+"${since[@]}"} 2>/dev/null \
    | python3 -c '
import json, re, sys
seen, order = {}, []
for raw in sys.stdin:
    line = raw.strip()
    lvl = msg = err = ""
    if line.startswith("{"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        lvl, msg, err = str(d.get("level", "")), str(d.get("msg", "")), str(d.get("error", ""))
    else:
        m = re.search(r"level=(\w+)", line)
        lvl = m.group(1) if m else ""
        m = re.search(r"msg=\"((?:[^\"\\]|\\.)*)\"", line)
        msg = m.group(1) if m else ""
        if not msg:
            m = re.match(r"^([EWF])\d{4} [0-9:.]+ +\d+ \S+\] (.*)", line)
            if m:
                lvl, msg = {"E": "error", "W": "warning", "F": "fatal"}[m.group(1)], m.group(2)
    if not msg or (lvl not in ("warn", "warning", "error", "fatal", "panic") and not msg.lower().startswith("failed")):
        continue
    text = (msg + (": " + err if err and err not in msg else ""))[:200]
    seen[text] = seen.get(text, 0) + 1
    if text in order:
        order.remove(text)
    order.append(text)
for text in order[-int(sys.argv[1]):]:
    print(text + ("  (x%d)" % seen[text] if seen[text] > 1 else ""))
' "$2" 2>/dev/null || true
}

# join_stuck_hint <unit> — one sentence for the failure an operator cannot read
# out of etcd's own lines: a joining server's etcd never caught up (it cannot
# publish itself, or stays a learner), because the etcd leader cannot open a
# connection to this node on :2380 — the leader sends a newcomer its data from
# wherever it runs, not from the --server node.
join_stuck_hint() {
  [[ "$1" == "k3s" ]] || return 0
  # Not grep -q: it exits at the first match, journalctl dies of SIGPIPE on its next
  # write, and under pipefail the pipeline fails — the hint never showed on a real host.
  journalctl -u k3s --no-pager -o cat -n 3000 ${JOIN_STARTED_AT:+--since "$JOIN_STARTED_AT"} 2>/dev/null \
    | grep -E 'not yet been promoted from learner|failed to publish local member to cluster through raft' >/dev/null || return 0
  log "  → this node's etcd has not caught up with the cluster: the etcd leader must be able to"
  log "    connect to this node on port 2380 to send it the data. This node's firewall admits:"
  log "    $(nft list set inet filter cluster_peers_v4 2>/dev/null | tr -d '\n\t ' | grep -o 'elements={[^}]*}' | sed 's/elements=//' || echo '?')"
  local closed
  closed="$(join_peer_ports_closed | xargs)"
  [[ -n "$closed" ]] && log "    This node cannot reach port 2380 on: ${closed} — those servers are down, or their firewall has not admitted this node."
  return 0
}

# fail_join <reason> — a join that installed k3s but did not finish. Shows what
# k3s said and, when it is safe, removes the k3s THIS run installed so re-running
# the same command starts clean (a leftover install would keep its old token and
# flags: a re-run skips the install when the version already matches). Never
# removes an install this run did not make, nor a server whose etcd already
# started — the cluster may list it as a member, and uninstalling would leave
# that member behind and block every later join of this node.
fail_join() {
  local reason="$1" unit=k3s uninstall="${K3S_BIN_DIR:-/usr/local/bin}/k3s-uninstall.sh"
  if [[ "$NODE_ROLE" == "worker" ]]; then
    unit=k3s-agent; uninstall="${K3S_BIN_DIR:-/usr/local/bin}/k3s-agent-uninstall.sh"
  fi
  log "Last problems k3s reported on this host (this attempt):"
  k3s_journal_errors "$unit" 8 | sed 's/^/    /'
  join_stuck_hint "$unit"
  if [[ "$K3S_FRESH_INSTALL" != true ]]; then
    error "${reason}. k3s was installed before this run, so it is left in place. journalctl -u ${unit} -n 100 for details."
  fi
  if [[ "$NODE_ROLE" == "worker" ]] && kubelet_ran_pods; then
    error "${reason}. This worker's kubelet already ran pods, so it is a registered node — k3s-agent is left in place. Fix the cause above, or delete the node on a server (kubectl delete node ${K8S_NODE_NAME:-<this node>}) and then run ${uninstall} here."
  fi
  if [[ "$NODE_ROLE" == "server" && -d "${K3S_DATA_DIR:-/var/lib/rancher/k3s}/server/db/etcd/member" ]]; then
    log "This server's etcd had started, so the cluster may list it as a member — checking..."
    local member_rc=0
    remove_own_etcd_learner || member_rc=$?
    case "$member_rc" in
      0) ;;  # removed, or never added: undo the install below like any other failed join
      3) error "${reason}. This server's etcd did finish joining — it is a voting member — so k3s is left in place: systemd keeps restarting it, and fixing the cause above lets it come up (journalctl -u k3s -n 100). If this server should not join after all, remove it: docs/operations/MULTI_NODE_RUNBOOK.md, \"Remove a node permanently\"." ;;
      *) error "${reason}. This server's etcd has already started, and the cluster could not be asked whether it still lists it as a member — k3s is left in place. On an existing server: insula etcd members; if it lists this node ($(detect_local_ipv4 2>/dev/null || echo 'its IP'):2380) as a learner, insula etcd remove-learner <ID>. Then run ${uninstall} here and re-run — docs/operations/MULTI_NODE_RUNBOOK.md, \"A server join that did not finish\"." ;;
    esac
  fi
  if [[ ! -x "$uninstall" ]] && ! command -v k3s &>/dev/null; then
    marker_clear join-in-progress
    error "${reason}. k3s is not on this host, so there is nothing to remove — re-running the same command starts clean."
  fi
  log "Removing the k3s this run installed, so the next attempt starts clean..."
  if ! remove_k3s_keeping_operator_files "$uninstall"; then
    error "${reason}. Removing k3s again failed — run ${uninstall} by hand before re-running."
  fi
  marker_clear join-in-progress
  error "${reason}. k3s was removed again, so re-running the same command starts clean. Fix the cause above first."
}

# remove_k3s_keeping_operator_files <uninstall-script> — k3s's uninstaller deletes
# all of /etc/rancher/k3s, including registries.yaml: the file an operator puts
# there BEFORE a join for registry mirrors or a private registry (bootstrap never
# writes it). Keep it, so the next attempt pulls the way the first one did.
# bootstrap rewrites its own config.yaml.d drop-ins on every run.
remove_k3s_keeping_operator_files() {
  local uninstall="$1" reg="${K3S_CONFIG_DIR:-/etc/rancher/k3s}/registries.yaml" keep="" had=false
  if [[ -f "$reg" ]]; then keep="$(cat "$reg")"; had=true; fi
  "$uninstall" >/dev/null 2>&1 || return 1
  if [[ "$had" == true ]]; then
    mkdir -p "$(dirname "$reg")"
    (umask 077; printf '%s\n' "$keep" > "$reg")
  fi
}

# insula_cli — the signed insula binary running this bootstrap (it exports its
# own path as PLATFORM_OPS_SELF_BIN), else one on PATH; empty for a bare
# scripts/bootstrap.sh run without it. From a checkout the variable names node.
insula_cli() {
  local self="${PLATFORM_OPS_SELF_BIN:-}"
  if [[ -n "$self" && -x "$self" && "$(basename "$self")" != node* ]]; then
    printf '%s\n' "$self"
    return 0
  fi
  command -v insula 2>/dev/null || true
}

# remove_own_etcd_learner — a server join that started etcd but never caught up
# leaves this node in the cluster as an etcd LEARNER: k3s's leader does not evict
# it, and since etcd admits one learner at a time it blocks the next server join.
# Remove it through an existing server's etcd, with the client certificate k3s
# wrote here, matched by this host's addresses and node name. k3s is stopped
# first, so its etcd cannot catch up and be promoted while it is being removed
# (the CLI also looks again right before removing). A learner has no vote, so
# this cannot touch quorum or data; a member that already votes is a finished
# etcd join, and stays — k3s is started again for it, and when etcd could not be
# asked. Returns 0 removed or never added, 3 a voter, 1 not checked.
remove_own_etcd_learner() {
  local cli tls="${K3S_DATA_DIR:-/var/lib/rancher/k3s}/server/tls/etcd" a ep host out="" rc was_active=false
  local args=()
  cli="$(insula_cli)"
  if [[ -z "$cli" || ! -r "${tls}/server-client.key" ]]; then
    log "  no insula CLI or etcd client certificate on this host to ask with"
    return 1
  fi
  for a in $(hostname -I 2>/dev/null) $(detect_local_ipv4 2>/dev/null) $(detect_local_ipv6 2>/dev/null); do
    args+=(--address "$a")
  done
  [[ -n "${K8S_NODE_NAME:-}" ]] && args+=(--name "$K8S_NODE_NAME")
  [[ ${#args[@]} -gt 0 ]] || return 1
  if systemctl is-active --quiet k3s 2>/dev/null; then
    was_active=true
    systemctl stop k3s 2>/dev/null || true
  fi
  rc=1
  for host in "$K3S_SERVER_IP" ${JOIN_PEERS_V4[@]+"${JOIN_PEERS_V4[@]}"} ${JOIN_PEERS_V6[@]+"${JOIN_PEERS_V6[@]}"}; do
    ep="$host"
    [[ "$ep" == *:* ]] && ep="[${ep}]"
    rc=0
    out="$("$cli" etcd remove-learner "${args[@]}" --endpoint "https://${ep}:2379" --tls-dir "$tls" 2>&1)" || rc=$?
    case "$rc" in
      0|3|4) break ;;
      2|127) break ;;  # this CLI has no `etcd` command — no other endpoint helps
    esac
  done
  case "$rc" in
    0|4) log "  ${out}"; return 0 ;;
  esac
  [[ "$was_active" == true ]] && { systemctl start --no-block k3s 2>/dev/null || true; }
  if [[ "$rc" == 3 ]]; then
    log "  ${out}"
    return 3
  fi
  log "  could not check: ${out:-no endpoint to ask}"
  return 1
}

# kubelet_ran_pods — the kubelet on this host has run pods: the node registered
# and became Ready at some point, so it may carry workloads.
kubelet_ran_pods() {
  [[ -n "$(ls -A "${KUBELET_DIR:-/var/lib/kubelet}/pods" 2>/dev/null)" ]]
}

# clear_unfinished_join — runs before install_k3s on a join. A previous join on
# this host that never finished (Ctrl-C, a dropped SSH session, or a failure that
# could not be undone) left k3s installed with ITS token and flags, and the
# version check below would skip the install and keep them. Undo it when nothing
# of it can be in the cluster yet.
clear_unfinished_join() {
  local unit=k3s uninstall="${K3S_BIN_DIR:-/usr/local/bin}/k3s-uninstall.sh" state
  if [[ "$NODE_ROLE" == "worker" ]]; then
    unit=k3s-agent; uninstall="${K3S_BIN_DIR:-/usr/local/bin}/k3s-agent-uninstall.sh"
  fi
  [[ -x "$uninstall" ]] || { marker_clear join-in-progress; return 0; }
  state="$(systemctl is-active "$unit" 2>/dev/null || true)"
  # Running: either a finished join (re-converge it) or not ours to judge.
  [[ "$state" == "active" ]] && { marker_clear join-in-progress; return 0; }
  if ! marker_exists join-in-progress; then
    # Installed but not running, and no record of a join this tool started: a
    # leftover from an older CLI, or a joined node whose k3s is down. Neither is
    # safe to remove blindly — and silently keeping it would re-use its old token.
    marker_exists bootstrap-complete && return 0
    error "k3s is installed on this host but ${unit} is not running (${state:-unknown}), and nothing records a finished join.
If this host never joined the cluster (an earlier attempt failed), remove it — ${uninstall} — and re-run.
If it did join, start ${unit} and check journalctl -u ${unit} instead."
  fi
  if [[ "$NODE_ROLE" == "worker" ]] && kubelet_ran_pods; then
    error "An earlier join on this host did not finish, but its kubelet ran pods afterwards — it is a registered node whose k3s-agent is now ${state:-down}. Start k3s-agent and check journalctl -u k3s-agent, or delete the node on a server (kubectl delete node ${K8S_NODE_NAME:-<this node>}) and then run ${uninstall} here."
  fi
  if [[ "$NODE_ROLE" == "server" && -d "${K3S_DATA_DIR:-/var/lib/rancher/k3s}/server/db/etcd/member" ]]; then
    log "An earlier join on this host did not finish after its etcd started — checking whether the cluster still lists it..."
    local member_rc=0
    remove_own_etcd_learner || member_rc=$?
    case "$member_rc" in
      0) ;;
      3) error "An earlier join on this host did not finish, but its etcd did: this node is a voting etcd member whose k3s is now ${state:-down}. Start k3s and check journalctl -u k3s. If this server should not join after all, remove it: docs/operations/MULTI_NODE_RUNBOOK.md, \"Remove a node permanently\"." ;;
      *) error "An earlier join on this host did not finish after its etcd started, and the cluster could not be asked whether it still lists this node. On an existing server: insula etcd members; if it lists this node as a learner, insula etcd remove-learner <ID>. Then run ${uninstall} here and re-run — docs/operations/MULTI_NODE_RUNBOOK.md, \"A server join that did not finish\"." ;;
    esac
  fi
  log "An earlier join on this host did not finish — removing its k3s so this run installs with the current token and flags..."
  remove_k3s_keeping_operator_files "$uninstall" || error "Removing the unfinished k3s install failed — run ${uninstall} by hand, then re-run."
  marker_clear join-in-progress
}

install_k3s_worker() {
  log "Installing k3s ${K3S_VERSION} (worker — joining ${K3S_SERVER_IP})..."

  # M12: private-network underlay (see install_k3s_server for context).
  # K3S_NODE_IP env var alone is not enough — k3s install.sh writes the
  # env file but the agent's ExecStart line is just `/usr/local/bin/k3s
  # agent` with no flags, and kubelet then auto-detects (picks public
  # eth0 + IPv6). We bake --node-ip / --node-external-ip into the
  # ExecStart via INSTALL_K3S_EXEC, which install.sh translates into
  # the systemd unit's command line. (Tested — env-var alone
  # left INTERNAL-IP=public on the Node object.)
  # Pin --node-ip explicitly (see install_k3s_server for rationale).
  #
  # Dual-stack: a worker joining a dual-stack cluster MUST register both
  # families or kubelet is rejected — the cluster CIDR carries v6 and a
  # v4-only --node-ip is exactly the mismatch that fails the join. The flag
  # therefore has to be passed to every node in the cluster, not just the first
  # server; MULTI_NODE_RUNBOOK.md says so explicitly.
  local exec_args=""
  local node_ipv6="" node_public_ipv6=""
  if [[ "$DUAL_STACK" == true ]]; then
    node_ipv6=$(resolve_dual_stack_node_ipv6) || exit 1
    # See the server-side comment: --node-external-ip publishes, so ULA-only
    # hosts announce no v6 rather than an off-link-unroutable one.
    node_public_ipv6=$(detect_node_ipv6 global-only || true)
    log "  dual-stack worker: node-v6=${node_ipv6} external-v6=${node_public_ipv6:-<none, no global v6 on this host>}"
  fi
  if [[ -n "$NODEIP_PIN_CIDR" ]]; then
    local private_ip public_ip
    private_ip=$(resolve_cluster_network_ip)
    if [[ -z "$private_ip" ]]; then
      error "No host IP found inside --cluster-network-cidr ${NODEIP_PIN_CIDR}. If using NetBird/Tailscale/etc, bring the overlay up first (or pass --netbird-management-url + --netbird-setup-key)."
    fi
    public_ip=$(hostname -I | awk '{print $1}')
    log "  private-network mode: --node-ip=${private_ip} --node-external-ip=${public_ip}"
    exec_args="agent --node-ip=${private_ip}${node_ipv6:+,${node_ipv6}} --node-external-ip=${public_ip}${node_public_ipv6:+,${node_public_ipv6}}"
  else
    # Public-underlay mode (workers) — see detect_public_ipv4() comment.
    local public_ip
    public_ip=$(detect_public_ipv4)
    if [[ -z "$public_ip" ]]; then
      error "Could not detect a non-VPN public IPv4 address. Set --cluster-network-cidr <CIDR> to pin the underlay manually."
    fi
    log "  public-underlay mode: --node-ip=${public_ip}, ExternalIP ${public_ip}${node_public_ipv6:+,${node_public_ipv6}}"
    exec_args="agent --node-ip=${public_ip}${node_ipv6:+,${node_ipv6}}"
    write_node_external_ip_dropin "$public_ip" "$node_public_ipv6"
    warn_if_private_external_ipv4 "$public_ip"
  fi

  # Stamp the platform-required labels at k3s-agent ExecStart time.
  # Without this, the worker joins unlabeled, the node-sync reconciler
  # (which only stamps SERVER nodes — see backend/src/modules/nodes/
  # k8s-sync.ts:hasExplicitHostLabel) skips the worker, and integration
  # tests think there are 0 tenant-capable workers (causing tier-flip
  # and drain suites to take the wrong code path). k3s passes
  # --node-label through to kubelet's initial registration which is
  # idempotent — operators can still flip them later via
  # `kubectl label --overwrite` from the control plane.
  #
  # host-tenant-workloads defaults to 'true' for workers per the
  # --help text ("workers exist to run tenants"); only an explicit
  # --host-tenant-workloads=false overrides.
  local worker_host_tenant="${HOST_CLIENT_WORKLOADS:-true}"
  exec_args="${exec_args} --node-label=insula.host/node-role=worker --node-label=insula.host/host-tenant-workloads=${worker_host_tenant}"

  # Worker installs hit the same peer-firewall gate as joining
  # servers: k3s-agent.service can't reach :6443 on the control
  # plane until our IP is pre-enrolled there. Tolerate the initial
  # curl|sh failure and let the extended poll catch the eventual
  # systemd-retried success.
  local install_rc=0 k3s_installer=""
  set +e
  assert_k3s_installer_pin
    k3s_installer="$(fetch_verified_script "$(k3s_installer_url)" "$K3S_INSTALLER_SHA256" k3s)" || exit 1
  # A zero-byte payload would be piped into `sh`, which succeeds and installs
  # NOTHING — a failed fetch must never look like a clean install.
  [[ -n "$k3s_installer" ]] || { printf 'ERROR: empty k3s installer payload — refusing to execute.\n' >&2; exit 1; }
  printf '%s' "$k3s_installer" | \
    INSTALL_K3S_VERSION="$K3S_VERSION" \
    INSTALL_K3S_EXEC="$exec_args" \
    K3S_URL="https://${K3S_SERVER_IP}:6443" \
    K3S_TOKEN="$K3S_TOKEN" \
    sh -
  install_rc=$?
  set -e
  if [[ $install_rc -ne 0 ]]; then
    command -v k3s &>/dev/null || fail_join "the k3s installer stopped before k3s was installed (rc=${install_rc})"
    # The preflight already proved the target answers and accepts the token.
    log "  k3s-agent has not finished starting yet (rc=${install_rc}); systemd retries every ~5 s."
    log "  Latest k3s-agent errors on this host:"
    k3s_journal_errors k3s-agent 5 | sed 's/^/    /'
    log "  Waiting up to 600 seconds (10 min). Ctrl-C is safe: re-running the same command"
    log "  first cleans up this unfinished join."
  fi

  log "Waiting for k3s agent to register (up to 600s)..."
  local _attempt
  for _attempt in $(seq 1 300); do
    if systemctl is-active --quiet k3s-agent; then
      log "k3s agent is running."
      return 0
    fi
    if (( _attempt % 30 == 0 )); then
      log "  still waiting ($((_attempt * 2))s) — latest k3s-agent problem: $(k3s_journal_errors k3s-agent 1 | tail -1)"
    fi
    sleep 2
  done
  fail_join "k3s-agent did not join the cluster within 600 seconds"
}

# detect_calico_mtu — pick the right Calico pod-network MTU.
#
# When the operator passes --calico-mtu N, that wins and we just
# echo N (validated upstream in parse_args / install_calico). When
# unset, the walk FOLLOWS THE NODE-IP UNDERLAY DECISION (
# fix — found on the staging rebuild):
#   * --cluster-network-cidr set (NODEIP_PIN_CIDR non-empty) → pod
#     traffic rides the mesh/private underlay, so walk the mesh
#     interfaces (wt0 = NetBird, tailscale0, wg0) first and use the
#     first one that's UP — its MTU is the smaller one and pinning
#     to public would fragment.
#   * no pin (public-underlay mode) → k3s advertises the public IP
#     and Calico's VXLAN/WG peers connect node-IP↔node-IP over the
#     default-route iface, so a mesh that is MERELY UP must not
#     shrink the MTU. (A NetBird wt0 at 1280 used to drag a
#     1500-byte public underlay down to calico mtu=1280 — losing
#     ~8% of every frame for a path pod traffic never takes.)
# Fall back to the default-route iface (typically eth0) either way.
#
# Subtracts 110 bytes for Calico's encapsulation overhead:
#   60 bytes — Calico-managed WireGuard (UDP/51821)
#   50 bytes — VXLAN (the IPPool encapsulation setting)
# Even when WireGuard is enabled and replaces VXLAN as the actual
# wire format for pod-to-pod traffic, Calico still installs a
# wireguard.cali interface whose MTU = pod-MTU − 60. Subtracting
# the full 110 leaves headroom for both encapsulation paths and
# any future kernel-overhead bumps.
#
# Floor: 1280 (IPv6 minimum). Ceiling: 8990 (jumbo-frame headroom).
# Echoes the chosen MTU to stdout; logs the derivation to stderr.
detect_calico_mtu() {
  if [[ -n "$CALICO_MTU" ]]; then
    echo "$CALICO_MTU"
    return 0
  fi

  local underlay_iface=""
  local underlay_mtu=""
  # Mesh-iface walk ONLY when node-ip is pinned into the mesh CIDR —
  # otherwise pod traffic rides the default-route iface and the mesh
  # MTU is irrelevant (see header).
  if [[ -n "${NODEIP_PIN_CIDR:-}" ]]; then
    for iface in wt0 wt1 tailscale0 wg0; do
      if ip link show "$iface" up >/dev/null 2>&1; then
        underlay_iface=$iface
        break
      fi
    done
  fi

  if [[ -z "$underlay_iface" ]]; then
    underlay_iface=$(ip -4 route show default 2>/dev/null \
      | awk '/default/ {print $5; exit}')
  fi

  if [[ -z "$underlay_iface" ]]; then
    warn "Could not detect underlay interface — defaulting Calico MTU to 1380 (assumes 1500-byte Ethernet)"
    echo "1380"
    return 0
  fi

  underlay_mtu=$(cat "/sys/class/net/${underlay_iface}/mtu" 2>/dev/null || echo "")
  if [[ -z "$underlay_mtu" ]] || ! [[ "$underlay_mtu" =~ ^[0-9]+$ ]]; then
    warn "Could not read MTU on ${underlay_iface} — defaulting Calico MTU to 1380"
    echo "1380"
    return 0
  fi

  local mtu=$((underlay_mtu - 110))
  # Clamp to reasonable bounds. RFC 8200 sets the IPv6 minimum link
  # MTU at 1280; going below that breaks dual-stack pods. Ceiling
  # accommodates jumbo-frame underlays (typical 9000) − 110 = 8890.
  if (( mtu < 1280 )); then
    warn "Detected Calico MTU ${mtu} (underlay ${underlay_iface}=${underlay_mtu}) is below the IPv6 minimum 1280 — clamping. Pod traffic on this cluster may have issues; consider increasing the underlay MTU."
    mtu=1280
  fi
  if (( mtu > 8990 )); then
    mtu=8990
  fi

  log "Calico MTU auto-detect: underlay iface=${underlay_iface} mtu=${underlay_mtu} → calico mtu=${mtu}" >&2
  echo "$mtu"
}

# ─── Cached, retried manifest fetch ──────────────────────────────────────────
#
# `kubectl apply -f <url>` inside a swallowed `|| true` is how two separate
# install steps failed invisibly: raw.githubusercontent.com
# answered 429 (a per-egress-IP rate limit) and the installer reported the
# downstream symptom minutes later — "Calico CRDs never registered", then
# "no matches for kind VolumeSnapshotClass". Neither message names the cause.
#
# Downloads to $2 with backoff, prefers an already-present copy (which is also
# the air-gapped install path), and returns non-zero with the HTTP status named
# so the caller can report something actionable.
fetch_manifest_cached() {
  local url="$1" dest="$2" tries="${3:-5}"
  if [[ -s "$dest" ]]; then
    log "  using pre-staged manifest ${dest}"
    return 0
  fi
  mkdir -p "$(dirname "$dest")"
  local _try _http=""
  for (( _try = 1; _try <= tries; _try++ )); do
    _http="$(curl -fsSL --max-time 60 -w '%{http_code}' -o "${dest}.tmp" "$url" 2>/dev/null || echo "000")"
    if [[ "$_http" == "200" && -s "${dest}.tmp" ]]; then
      mv "${dest}.tmp" "$dest"
      return 0
    fi
    rm -f "${dest}.tmp"
    warn "  download failed (HTTP ${_http}) for ${url##*/}, attempt ${_try}/${tries} — retrying in $(( _try * 10 ))s"
    sleep $(( _try * 10 ))
  done
  warn "  giving up on ${url} (last HTTP ${_http})"
  return 1
}

install_calico() {
  export KUBECONFIG

  if kubectl get namespace calico-system &>/dev/null 2>&1; then
    log "Calico already installed, skipping."
    return 0
  fi

  log "Installing Calico ${CALICO_VERSION}..."

  # The tigera-operator installs its own operator.tigera.io CRDs at RUNTIME (the manifest
  # declares NONE — apply creates only ns/SA/roles/Deployment). On a constrained/loaded
  # apiserver the operator's startup CRD-install/leader-election can stall (it logs only its
  # version then goes quiet), so the CRDs are slow to appear and a stuck operator won't
  # self-recover. `apply --server-side` (idempotent, sidesteps the client-side size limit on
  # Calico's later CRDs), wait generously for the CRDs, and if they're still missing midway
  # RESTART the operator once to kick a hung startup. (VM tier centos-stream-10 first-server
  # bootstrap: operator stalled → CRDs never registered → "no matches for kind
  # Installation".)
  local calico_url="https://raw.githubusercontent.com/projectcalico/calico/${CALICO_VERSION}/manifests/tigera-operator.yaml"
  local calico_manifest="/var/lib/insula/cache/tigera-operator-${CALICO_VERSION}.yaml"
  log "Installing tigera-operator (its runtime CRDs can take a few min on slow hardware)..."

  # Fetch to a FILE first, with retries, instead of letting kubectl pull the
  # URL inside a swallowed `|| true`.
  #
  # WHY: raw.githubusercontent.com answered 429 Too Many
  # Requests — a per-egress-IP rate limit, nothing to do with this cluster.
  # `kubectl apply -f <url> >/dev/null 2>&1 || true` discarded that, so nothing
  # was created and the install reported "Calico CRDs never registered" FIVE
  # MINUTES LATER. The operator is then sent looking at a healthy operator that
  # was never deployed. A pre-staged copy at $calico_manifest is used when
  # present, which also covers air-gapped installs.
  if ! fetch_manifest_cached "$calico_url" "$calico_manifest"; then
    error "Could not download the tigera-operator manifest from ${calico_url}. Pre-stage it at ${calico_manifest} and re-run."
    return 1
  fi

  # Calico's projectcalico.org resources run in one of two modes: the
  # aggregation API server over v1 CRDs (crd.projectcalico.org), or native v3
  # CRDs. The operator picks the mode from the CRDs ALREADY present, and since
  # 3.33 a brand-new install defaults to native v3 — while every cluster
  # installed before keeps the API server (an upgrade never switches modes;
  # moving is a maintenance-window migration). Applying the v1 CRDs first keeps
  # fresh installs in the same mode as the existing fleet, so there is one
  # Calico to test, not two. It is the same command Calico documents for
  # upgrading an API-server cluster, and what host-migration
  # 2026.10.17/0007 applies to existing ones. The APIServer CR below then runs
  # calico-apiserver as before.
  local calico_crd_url="https://raw.githubusercontent.com/projectcalico/calico/${CALICO_VERSION}/manifests/v1_crd_projectcalico_org.yaml"
  local calico_crd_manifest="/var/lib/insula/cache/calico-v1-crds-${CALICO_VERSION}.yaml"
  if ! fetch_manifest_cached "$calico_crd_url" "$calico_crd_manifest"; then
    error "Could not download the Calico v1 CRD manifest from ${calico_crd_url}. Pre-stage it at ${calico_crd_manifest} and re-run."
    return 1
  fi
  local _apply_out
  if ! _apply_out="$(kubectl apply --server-side --force-conflicts -f "$calico_crd_manifest" 2>&1)"; then
    error "Calico v1 CRD apply failed: $(printf '%s' "$_apply_out" | tail -3 | tr '\n' ' ')"
    return 1
  fi
  if ! _apply_out="$(kubectl apply --server-side --force-conflicts -f "$calico_manifest" 2>&1)"; then
    error "tigera-operator apply failed: $(printf '%s' "$_apply_out" | tail -3 | tr '\n' ' ')"
    return 1
  fi
  kubectl wait --for=condition=available --timeout=180s \
    deployment/tigera-operator -n tigera-operator >/dev/null 2>&1 || true
  local _crd _kicked=false calico_ok=true
  for _crd in installations.operator.tigera.io apiservers.operator.tigera.io; do
    local ci=0 got=false
    while (( ci < 300 )); do
      kubectl get crd "$_crd" &>/dev/null && { got=true; break; }
      if (( ci >= 150 )) && [[ "$_kicked" == "false" ]]; then
        warn "  tigera-operator has not created its CRDs after 150s — restarting it once to kick startup..."
        kubectl -n tigera-operator delete pod -l k8s-app=tigera-operator --ignore-not-found >/dev/null 2>&1 || true
        _kicked=true
      fi
      sleep 5; ci=$((ci + 5))
    done
    if [[ "$got" == "true" ]]; then
      kubectl wait --for=condition=established --timeout=60s crd/"$_crd" >/dev/null 2>&1 || calico_ok=false
    else
      calico_ok=false
    fi
  done
  [[ "$calico_ok" == "true" ]] || \
    error "Calico CRDs (installations/apiservers.operator.tigera.io) never registered after 5 min + an operator restart."

  # Calico networking config:
  #   * encapsulation: VXLAN — Calico's pod-network packet format. Stays
  #     even though we now ALSO encrypt with Calico-managed WireGuard;
  #     pod packets ride VXLAN (interoperable with all CNI tooling) inside
  #     the WireGuard tunnel between nodes.
  #   * wireguard.enabled: true — Calico encrypts ALL pod-to-pod traffic
  #     between nodes. Single uniform mechanism whether the underlay is
  #     a public network, a private cloud network, or an operator VPN.
  #     Prevents the double-encap MTU+reconcile bugs we hit running
  #     VXLAN-over-NetBird-WireGuard.
  #   * wireguard.port: 51821 — non-standard port to avoid collisions
  #     with NetBird (51820) on the same hosts.
  #   * bgp: Disabled — no BIRD process, one less failure surface.
  #   * mtu: detect_calico_mtu — picks the smallest of the local node's
  #     viable underlays (mesh-first via wt0/tailscale0/wg0, else
  #     default-route iface) and subtracts 110 for Calico's WG + VXLAN
  #     overhead. Operator can override via --calico-mtu N. Pinning
  #     here (instead of relying on Calico's auto-discovery) avoids
  #     the Felix MTU loop and surfaces the chosen value in `bootstrap`
  #     logs for post-mortem.
  #   * nodeAddressAutodetectionV4: when --cluster-network-cidr is set,
  #     pin to that CIDR explicitly. Otherwise inherit k3s' --node-ip
  #     choice via 'kubernetes: NodeInternalIP'. Calico's VXLAN/WG
  #     tunnel endpoint follows whichever IP k3s already advertised
  #     for the kubelet/apiserver — wt0 mesh IP if NetBird is up, else
  #     the default-route public IP. This matches per-node correctness
  #     in mixed clusters where some nodes joined publicly and others
  #     via the mesh.
  local autodetect_block=""
  # ipv6_pool carries the sibling IPv6 ipPool, emitted only under
  # --dual-stack. Calico has supported IPv6 pools with VXLAN
  # encapsulation (no BGP) since v3.22, so `bgp: Disabled` — which the
  # platform relies on — is compatible; before that IPv6 did require
  # BIRD, which is why this used to be a placeholder.
  # blockSize 122 is Calico's IPv6 default (valid 116–128); a /56 pool
  # yields far more blocks than a node ever claims.
  local ipv6_pool=""
  local autodetect_v6_block=""
  if [[ "$DUAL_STACK" == true ]]; then
    ipv6_pool="
    - blockSize: 122
      cidr: ${POD_CIDR_V6}
      encapsulation: VXLAN
      natOutgoing: Enabled
      nodeSelector: all()"
  fi
  if [[ -n "$NODEIP_PIN_CIDR" ]]; then
    autodetect_block="    nodeAddressAutodetectionV4:
      cidrs:
      - ${NODEIP_PIN_CIDR}"
    # Pinned underlay: the v6 side must autodetect from the SAME range the
    # v6 --node-ip was resolved from, or Calico would pick a public address
    # and split pod traffic across two underlays.
    if [[ "$DUAL_STACK" == true && -n "${NODEIP_PIN_CIDR_V6:-}" ]]; then
      autodetect_v6_block="
    nodeAddressAutodetectionV6:
      cidrs:
      - ${NODEIP_PIN_CIDR_V6}"
    fi
  else
    # Inherit k3s' --node-ip choice: Calico picks whatever IP
    # Node.status.addresses[InternalIP] already shows. install_k3s_*
    # auto-detects wt0 / tailscale0 and pins --node-ip to the mesh
    # IP when present, else to the default-route IP. By inheriting
    # via 'kubernetes: NodeInternalIP' we get the right behavior on
    # both public-only and mesh-private nodes without needing
    # separate code paths or per-node Installation overrides.
    #
    # Earlier we used 'skipInterface' to exclude
    # known VPN tunnel names. That worked for pure-public clusters
    # but actively broke mesh-private nodes — Calico would skip wt0
    # and pick the public NIC for its tunnel endpoint, even after
    # k3s --node-ip pinned the kubelet-side IP to the mesh address.
    # The result was Node.status.InternalIP = mesh, but Calico
    # tunnels (VXLAN/WG outer header) sourced from public NIC →
    # firewall on the receiving server dropped the packet because
    # cluster_peers_v4 contained the mesh IP, not the public one.
    autodetect_block="    nodeAddressAutodetectionV4:
      kubernetes: NodeInternalIP"
    # Same inheritance for v6: kubelet registered both families on the Node
    # (install_k3s_* passes --node-ip=<v4>,<v6> under --dual-stack), so
    # NodeInternalIP resolves to the address we already chose.
    if [[ "$DUAL_STACK" == true ]]; then
      autodetect_v6_block="
    nodeAddressAutodetectionV6:
      kubernetes: NodeInternalIP"
    fi
  fi
  autodetect_block="${autodetect_block}${autodetect_v6_block}"

  # controlPlaneReplicas=1 — Tigera's default of 2 is tuned for clusters
  # with 100+ nodes. The project target audience (single hosting operator,
  # 50-100 clients, typically 3-10 cluster nodes) doesn't benefit from
  # 2 calico-apiserver + 2 calico-kube-controllers; on small clusters the
  # redundant pods are pure overhead (~5m CPU + ~95 MiB combined). Larger
  # deployments can override post-bootstrap with:
  #   kubectl patch installation default --type=merge -p \
  #     '{"spec":{"controlPlaneReplicas":2}}'
  # NOTE: typha replicas are NOT settable here — the Tigera operator's
  # built-in typha autoscaler computes replicas from node count and the
  # Installation CR's typhaDeployment.spec.replicas field is silently
  # dropped at admission. For small clusters where 2 typhas is excess,
  # there is no supported override.
  local calico_mtu
  calico_mtu=$(detect_calico_mtu)
  log "Calico Installation will use mtu=${calico_mtu}"

  # typha MUST tolerate node.kubernetes.io/network-unavailable or a rebooted
  # single-node cluster deadlocks and never comes back.
  #
  # Since kubelet graceful node shutdown landed, pods are TERMINATED on
  # shutdown rather than restarted in place, so their controllers create
  # replacements that have to be SCHEDULED at boot. typha is a Deployment, and
  # at boot the node still carries network-unavailable:NoSchedule — a taint
  # only a healthy calico-node clears, while calico-node refuses to start
  # without a ready Typha ("Typha discovery enabled but discovery failed").
  # Observed on the DEV cluster: every workload sat Pending until
  # the taint was removed by hand. Multi-node clusters hide it because typha
  # schedules elsewhere.
  #
  # Safe because typha runs hostNetwork: true — it does not need the CNI it is
  # helping to bring up. Tolerations REPLACE the operator's list, so the
  # server-only taint is restated here.
  cat <<EOF | kubectl apply -f -
apiVersion: operator.tigera.io/v1
kind: Installation
metadata:
  name: default
spec:
  controlPlaneReplicas: 1
  typhaDeployment:
    spec:
      template:
        spec:
          tolerations:
          - key: insula.host/server-only
            operator: Exists
            effect: NoSchedule
          - key: node.kubernetes.io/network-unavailable
            operator: Exists
            effect: NoSchedule
  calicoNetwork:
    bgp: Disabled
    mtu: ${calico_mtu}
${autodetect_block}
    ipPools:
    - blockSize: 26
      cidr: 10.42.0.0/16
      encapsulation: VXLAN
      natOutgoing: Enabled
      nodeSelector: all()${ipv6_pool}
---
apiVersion: operator.tigera.io/v1
kind: APIServer
metadata:
  name: default
spec: {}
EOF

  log "Waiting for Calico pods..."
  sleep 10
  kubectl wait --for=condition=ready pod -l k8s-app=calico-node \
    -n calico-system --timeout=180s 2>/dev/null \
    || warn "Calico pods not ready yet — they may need more time."

  # issue: Felix sometimes does not install the cross-node
  # /26 routes via vxlan.calico after the initial Installation apply,
  # leaving cluster-internal Service traffic broken until the DaemonSet
  # is rolled. Empirically, a single rollout-restart of calico-node DS
  # forces Felix to converge on the autodetect cidrs setting and
  # populate the missing routes.
  # Only run it when node-ip pinning is in force (explicit flag) - the
  # case where the Calico autodetect block was reconfigured to cidrs.
  if [[ -n "$NODEIP_PIN_CIDR" ]]; then
    log "Forcing calico-node convergence on autodetect cidrs..."
    kubectl rollout restart daemonset/calico-node -n calico-system 2>/dev/null || true
    kubectl rollout status daemonset/calico-node -n calico-system --timeout=180s 2>/dev/null \
      || warn "calico-node rollout did not converge in 180s — verify cross-node routes manually with 'ip route show dev vxlan.calico'"
  fi

  # Enable Calico WireGuard now that the FelixConfiguration CRD has
  # been registered by the Tigera operator. WireGuard is always-on,
  # regardless of underlay (public / cloud private net / operator VPN),
  # giving uniform pod-to-pod encryption + a single encap layer (vs
  # the brittle VXLAN-over-NetBird-WireGuard double-encap we had).
  # Port 51821 chosen to avoid NetBird's default 51820 — both can run
  # side-by-side on the same hosts.
  log "Enabling Calico WireGuard (port 51821)..."
  # Wait up to 60s for the FelixConfiguration CRD to be FULLY
  # registered — the CRD object existing isn't enough; kubectl's
  # API discovery has to refresh too. We probe with `api-resources`
  # which forces a fresh discovery.
  local _attempts=0
  while ! kubectl api-resources --api-group=projectcalico.org 2>/dev/null \
        | grep -q "^felixconfigurations"; do
    _attempts=$((_attempts+1))
    if [[ $_attempts -ge 30 ]]; then
      warn "FelixConfiguration CRD not API-registered within 60s — applying anyway."
      break
    fi
    sleep 2
  done
  # xdpEnabled / genericXDPEnabled are turned off because we do not use
  # Felix's XDP-based prefilter (we run iptables dataplane + VXLAN). When
  # an unrelated XDP program is already attached to lo (e.g. NetBird's
  # nb_xdp_prog in xdpgeneric mode), Felix otherwise enters a tight retry
  # loop trying to replace/wipe it — observed burning ~700-900m CPU per
  # node on the staging cluster.
  #
  # Apply with retry: even after `api-resources` lists the CRD, the
  # apiserver's RESTMapper cache may stay stale for 30-60s, so a single
  # kubectl apply often fails with "no matches for kind FelixConfiguration".
  # Retry up to 5 minutes total before giving up. Caught fresh-install
  # on Ubuntu 24.04 testing host.
  # Dual-stack: WireGuard for IPv6 pod traffic too, on 51822 (51820 NetBird, 51821
  # Calico IPv4). Without it Calico falls back to plain VXLAN over the nodes' IPv6
  # addresses, which the host firewall drops — cross-node IPv6 between pods never
  # worked on a dual-stack cluster until this was set.
  local _felix_v6=""
  if [[ "$DUAL_STACK" == true ]]; then
    _felix_v6='
  wireguardEnabledV6: true
  wireguardListeningPortV6: 51822'
  fi
  local _felix_yaml="apiVersion: projectcalico.org/v3
kind: FelixConfiguration
metadata:
  name: default
spec:
  wireguardEnabled: true
  wireguardListeningPort: 51821${_felix_v6}
  xdpEnabled: false
  genericXDPEnabled: false"
  local _apply_attempts=0
  while true; do
    if printf '%s\n' "$_felix_yaml" | kubectl apply -f - 2>/dev/null; then
      break
    fi
    _apply_attempts=$((_apply_attempts+1))
    if [[ $_apply_attempts -ge 60 ]]; then
      error "FelixConfiguration apply still failing after 5 minutes; bailing."
    fi
    sleep 5
  done

  marker_set "calico-installed"
  log "Calico CNI installed (WireGuard enabled, port 51821$([[ "$DUAL_STACK" == true ]] && echo "; IPv6 on 51822"))."
}

# ─── Phase 3: Platform Components ────────────────────────────────────────────

install_helm() {
  if command -v helm &>/dev/null; then
    log "Helm already installed: $(helm version --short)"
    return 0
  fi

  log "Installing Helm..."
  local helm_installer
  helm_installer="$(fetch_verified_script \
    "https://raw.githubusercontent.com/helm/helm/${HELM_INSTALLER_REF}/scripts/get-helm-3" \
    "$HELM_INSTALLER_SHA256" helm)" || exit 1
  # A zero-byte payload would be piped into `bash`, which succeeds and installs
  # NOTHING — a failed fetch must never look like a clean install.
  [[ -n "$helm_installer" ]] || { printf 'ERROR: empty helm installer payload — refusing to execute.\n' >&2; exit 1; }
  printf '%s' "$helm_installer" | bash
  log "Helm installed."
}

install_flux_cli() {
  if [[ "$SKIP_FLUX" == true ]]; then return 0; fi

  if command -v flux &>/dev/null; then
    local have
    have=$(flux version --client 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
    if [[ "$have" == "$FLUX_VERSION" ]]; then
      log "Flux CLI v${FLUX_VERSION} already installed."
      return 0
    fi
    # A different CLI version would deploy different controller versions
    # on `flux install` — reinstall at the pin rather than silently using
    # whatever happens to be on the node (e.g. from an older bootstrap).
    log "Flux CLI v${have:-unknown} present but pin is v${FLUX_VERSION} — reinstalling at the pin..."
  else
    log "Installing Flux CLI v${FLUX_VERSION}..."
  fi
  # The official installer honours FLUX_VERSION (bare semver, no 'v').
  local flux_installer
  flux_installer="$(fetch_verified_script "https://raw.githubusercontent.com/fluxcd/flux2/v${FLUX_VERSION}/install/flux.sh" "$FLUX_INSTALLER_SHA256" flux)" || exit 1
  # A zero-byte payload would be piped into `sh`, which succeeds and installs
  # NOTHING — a failed fetch must never look like a clean install.
  [[ -n "$flux_installer" ]] || { printf 'ERROR: empty flux installer payload — refusing to execute.\n' >&2; exit 1; }
  printf '%s' "$flux_installer" | FLUX_VERSION="$FLUX_VERSION" bash
  log "Flux CLI v${FLUX_VERSION} installed."
}

# How many times a helm invocation is attempted when it fails with a
# network-shaped error. 1 disables the retry entirely.
HELM_RETRY_ATTEMPTS="${HELM_RETRY_ATTEMPTS:-3}"

# stderr patterns that mean "the upstream blinked", not "this chart is wrong".
# Deliberately textual — matching bare status numbers would false-positive on
# release names, image tags and resource counts.
HELM_TRANSIENT_ERROR_RE='failed to fetch|failed to download|connection refused|connection reset|no such host|i/o timeout|TLS handshake timeout|temporary failure in name resolution|unexpected EOF|net/http: request canceled|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out|Too Many Requests|try again later'

# Helm wrapper with a narrow transient-failure retry.
#
# Chart pulls reach third-party infrastructure that fails intermittently. The
# charts.longhorn.io index points its download URLs at GitHub release assets,
# so a GitHub 5xx surfaces as
#   Error: failed to fetch .../longhorn-1.12.0.tgz : 500 Internal Server Error
# and, under `set -euo pipefail`, aborted the whole bootstrap after ~20 minutes
# of successful work. Reported by an operator; the same URL served
# 200 minutes later, so the run only ever needed to ask twice.
#
# The retry is deliberately narrow: it fires ONLY when helm's stderr matches
# HELM_TRANSIENT_ERROR_RE. A genuine failure (bad values, a rollout that never
# goes Ready, a quota block) still fails on the FIRST attempt — several installs
# here run `--wait --timeout 600s`, and blind retries would turn one doomed
# 10-minute wait into 30.
#
# stderr is captured into a variable (fd 3 dance — no temp file, nothing to
# clean up) so it can be pattern-matched, then replayed to fd 2. stdout streams
# straight through untouched, so `$(helm_cmd ...)` capture and `2>/dev/null` at
# call sites behave exactly as before.
helm_cmd() {
  local attempt=1 rc backoff err
  while :; do
    rc=0
    if [[ -t 1 ]]; then
      # Nobody is reading helm's stdout — fold it into the captured stream so a
      # chart install contributes one line to the screen instead of forty.
      { err="$(helm --kubeconfig="$KUBECONFIG" "$@" 2>&1)" || rc=$?; }
      [[ -n "$err" ]] && ui_record "helm $* → ${rc}"$'\n'"$err"
      (( rc != 0 )) && [[ -n "$err" ]] && printf '%s\n' "$err" >&2
    else
      { err="$(helm --kubeconfig="$KUBECONFIG" "$@" 2>&1 1>&3)" || rc=$?; } 3>&1
      [[ -n "$err" ]] && printf '%s\n' "$err" >&2
    fi
    if (( rc == 0 )) || (( attempt >= HELM_RETRY_ATTEMPTS )) \
       || ! grep -qEi "$HELM_TRANSIENT_ERROR_RE" <<<"$err"; then
      return "$rc"
    fi
    backoff=$(( attempt * 15 ))
    warn "helm ${1:-} hit a transient upstream error (attempt ${attempt}/${HELM_RETRY_ATTEMPTS}) — retrying in ${backoff}s..."
    sleep "$backoff"
    attempt=$(( attempt + 1 ))
  done
}

# fetch_pinned_chart <repo>/<chart> <version>
# Pulls the chart archive, checks it against CHART_SHA256 and prints the path
# of the verified archive, which the caller installs instead of the repo ref.
# Kept under CHART_CACHE_DIR, so a re-run reuses an archive that still matches
# instead of fetching it again. Fails — never installs — on a missing pin or a
# digest that does not match.
CHART_CACHE_DIR="/var/lib/hosting-platform/charts"
fetch_pinned_chart() {
  local ref="$1" ver="$2" name want archive pull_dir pulled
  name="${ref#*/}"
  want="${CHART_SHA256[${name}-${ver#v}]:-}"
  if [[ -z "$want" ]]; then
    echo "no pinned SHA-256 for chart ${ref} ${ver} — add it to CHART_SHA256 in bootstrap.sh" >&2
    return 1
  fi
  archive="${CHART_CACHE_DIR}/${name}-${ver#v}.tgz"
  if [[ -f "$archive" ]] && echo "${want}  ${archive}" | sha256sum -c - >/dev/null 2>&1; then
    printf '%s\n' "$archive"
    return 0
  fi
  mkdir -p "$CHART_CACHE_DIR"
  pull_dir="$(mktemp -d "${CHART_CACHE_DIR}/.pull.XXXXXX")"
  if ! helm_cmd pull "$ref" --version "$ver" -d "$pull_dir" >/dev/null; then
    rm -rf "$pull_dir"
    echo "helm pull ${ref} ${ver} failed" >&2
    return 1
  fi
  pulled=( "$pull_dir"/*.tgz )
  if [[ ${#pulled[@]} -ne 1 || ! -f "${pulled[0]}" ]] \
     || ! echo "${want}  ${pulled[0]}" | sha256sum -c - >/dev/null 2>&1; then
    rm -rf "$pull_dir"
    echo "chart ${ref} ${ver} does not match its pinned SHA-256 — refusing to install it" >&2
    return 1
  fi
  mv -f "${pulled[0]}" "$archive"
  rm -rf "$pull_dir"
  printf '%s\n' "$archive"
}

# kubectl wrapper. Quiet on the operator's screen, complete in the transcript.
#
# The subtlety that dictates the shape: over a hundred call sites read kubectl's
# stdout via `$(kctl get … -o jsonpath=…)`. Swallowing stdout unconditionally
# would return empty strings to all of them and break the install in a way that
# looks like a cluster fault. So the test is `[ -t 1 ]` — "is MY stdout the
# terminal right now?":
#   • command substitution / redirect → stdout is a pipe → pass through untouched.
#     The caller wanted the bytes; it gets them, byte for byte.
#   • statement position on a TTY     → nobody is reading them → capture, record
#     to the transcript, and show them only if the command FAILED.
# In plain mode (--remote, CI) stdout is a file, so everything passes through and
# the log stays exhaustive — which is what a log is for.
kctl() {
  if [[ -t 1 ]]; then
    local _out _rc=0
    _out="$(kubectl --kubeconfig="$KUBECONFIG" "$@" 2>&1)" || _rc=$?
    # Secret VALUES never reach the transcript: `create secret --from-literal=K=V`
    # is how several bootstrap secrets are made, and the recorded command line
    # used to carry them verbatim (a seeded admin password sat in a node log).
    # Redacted per ARGUMENT (before flattening), so a value with spaces is
    # covered whole.
    local _cmd="kubectl" _a _kv
    for _a in "$@"; do
      if [[ "$_a" == --from-literal=*=* ]]; then
        _kv="${_a#--from-literal=}"
        _a="--from-literal=${_kv%%=*}=<redacted>"
      fi
      _cmd+=" ${_a}"
    done
    [[ -n "$_out" ]] && ui_record "${_cmd} → ${_rc}"$'\n'"$_out"
    (( _rc != 0 )) && [[ -n "$_out" ]] && printf '%s\n' "$_out" >&2
    return "$_rc"
  fi
  kubectl --kubeconfig="$KUBECONFIG" "$@"
}

# Fetch a pod's logs ONCE, force them into the transcript, and echo them back
# for the caller to grep or print.
#
# WHY THIS EXISTS. `kctl` decides what to do with output by `[ -t 1 ]`:
#
#   kctl logs …                 statement position on a TTY → suppressed from
#                               the screen, but ui_record'ed to the transcript
#   kctl logs … | sed …         stdout is a PIPE → passthrough. Reaches the
#                               SCREEN and is recorded NOWHERE
#   x=$(kctl logs …)            command substitution → captured, recorded NOWHERE
#
# Every one-shot pod in the mail bootstrap read its logs through one of the two
# unrecorded forms, so the single most valuable diagnostic in the whole install
# — what the Stalwart configure pod actually did — existed only as text that
# scrolled past on a terminal. `/var/log/insula-bootstrap.log` had a gap between
# "condition met" and the next step. That is how an ACME order that never
# succeeded looked exactly like a clean install (see fire_stalwart_acme_renewal).
#
# Capturing explicitly and calling ui_record ourselves is what makes the output
# survive. Reading ONCE also stops the same logs being fetched three times to
# answer three different questions about them.
capture_pod_logs() { # <namespace> <pod> [label] → logs on stdout
  local ns="$1" pod="$2" label="${3:-$2}" out=""
  out="$(kctl logs -n "$ns" "$pod" 2>&1)" || true
  if [[ -n "$out" ]]; then
    ui_record "POD LOGS ${label} (${ns}/${pod})"$'\n'"$out"
  else
    # An empty log is itself a finding — it means the container produced no
    # output at all, which is different from "we did not look".
    ui_record "POD LOGS ${label} (${ns}/${pod}) — EMPTY"
  fi
  printf '%s' "$out"
}

# Show captured pod logs on screen, indented and dimmed, without re-fetching.
# Pass the text, not the pod name — the caller already has it.
print_pod_logs() { # <text> [indent]
  local text="$1" indent="${2:-    }"
  [[ -n "$text" ]] || return 0
  if ui_is_rich; then
    printf '%s%s%s\n' "$UI_C_DIM" "$(sed "s/^/${indent}/" <<<"$text")" "$UI_C_RESET"
  else
    sed "s/^/${indent}/" <<<"$text"
  fi
}

install_traefik() {
  # Idempotency: check for the DaemonSet, not a Deployment or the chart.
  if kctl get daemonset -n traefik traefik &>/dev/null 2>&1; then
    log "Traefik already installed, skipping."
    return 0
  fi

  log "Installing Traefik v3 Ingress Controller..."
  helm_cmd repo add --force-update traefik https://traefik.github.io/charts 2>/dev/null || true
  helm_cmd repo update

  # Traefik's Service stays single-stack on a dual-stack install too. The
  # ingress-external-ips reconciler patches every node ExternalIP onto it, IPv6
  # ones included, and the apiserver accepts those on a SingleStack IPv4
  # Service. Clients reach Traefik on the nodes' hostPorts in both families.
  # (This used to pass service.ipFamilyPolicy, which no chart here renders and
  # chart 42.3.1's schema refuses; only service.spec reaches the Service.)

  # DaemonSet + hostPort: one pod per eligible node binds directly on
  # host ports 80 and 443. hostPort without hostNetwork means Traefik's
  # entrypoints listen on container ports 8000/8443 and the kernel
  # DNAT rule maps those to host 80/443 — no root required (Traefik
  # runs as UID 65532 by default), and client source IPs are preserved
  # (DNAT changes destination only).
  #
  # updateStrategy override (maxUnavailable=1, maxSurge=0): the Traefik
  # chart defaults a DaemonSet to maxUnavailable=0/maxSurge=1. That default
  # DEADLOCKS a hostPort DaemonSet on rollout — the surge replica is pinned
  # by nodeAffinity to the same node as the pod it replaces, and cannot bind
  # the node's :80/:443 (still held by the old pod), so it stays Pending
  # forever and the roll never advances past the first node. maxSurge=0 +
  # maxUnavailable=1 deletes-then-recreates one pod at a time, which is the
  # only correct strategy when the pods own a fixed host port. (Observed on
  # staging: a chart-default roll wedged for 22h with one Pending
  # surge pod.)
  #
  # HTTP→HTTPS redirect is handled at the EntryPoint level (permanent=true),
  # replacing the per-Ingress ssl-redirect annotation pattern. Per-route
  # overrides are still possible via a RedirectScheme Middleware.
  #
  # Providers: kubernetesCRD only (IngressRoute + Middleware + TLSOption CRDs).
  # kubernetesIngress is explicitly disabled so stale Ingress objects in the
  # cluster don't get silently processed.
  #
  # allowCrossNamespace=true lets IngressRoutes in tenant namespaces
  # reference shared Middleware CRs in the traefik/platform namespace
  # (crowdsec, modsecurity-crs, compress, admin-auth-cookie, …).
  #
  # SECURITY BOUNDARY: this flag ALSO permits cross-namespace Service
  # refs in routes[].services[] — i.e. an actor who could write
  # IngressRoute CRDs could route a tenant hostname at platform-api or
  # another tenant's Service. We accept this because:
  #   1. Tenants have NO kubectl access — only the platform-api SA
  #      writes IngressRoutes (backend/src/modules/ingress-routes/
  #      traefik-apply.ts).
  #   2. The platform-api code path NEVER sets services[].namespace;
  #      the omitted-namespace default is the IngressRoute's own ns
  #      (= the tenant namespace).
  #   3. Defence-in-depth: traefik-types.ts buildIngressRoute() throws
  #      at build time if any service ref carries a non-empty
  #      namespace that doesn't match the route's namespace, catching
  #      future programming errors before they reach Traefik.
  # Revisit this comment if any of those three invariants change.
  #
  # allowExternalNameServices=true is required by the private-worker-
  # tunnel feature whose per-client routes point at ExternalName
  # Services in platform-system. Same cross-namespace concerns +
  # same mitigations as above.
  #
  # nodeAffinity excludes nodes where the operator has opted them out of
  # ingress traffic (ingress-mode=none) or marked them private-only.
  #
  # externalTrafficPolicy is DELIBERATELY NOT SET HERE — it cannot be.
  # The apiserver only accepts .spec.externalTrafficPolicy on a Service it
  # considers externally accessible: type LoadBalancer, type NodePort, or a
  # ClusterIP Service whose .spec.externalIPs is NON-EMPTY. At helm-install
  # time this Service is ClusterIP with no externalIPs yet (the
  # ingress-external-ips reconciler adds them later, from the live Node), so
  # setting the policy here fails the install outright:
  #
  #   Error: Service "traefik" is invalid: spec.externalTrafficPolicy:
  #   Invalid value: "Local": may only be set for externally-accessible services
  #
  # which is exactly what a fresh --dual-stack bootstrap hit,
  # after the policy was added here on the strength of a LIVE-cluster patch that
  # had set BOTH fields at once. The two fields are only jointly valid, so the
  # reconciler owns both and patches them in a SINGLE patch every 5 min
  # (k8s/base/ingress-external-ips/cronjob.yaml). It also must stay the sole
  # owner of externalIPs: a value baked in here would be re-imposed by every
  # `helm upgrade`, dropping the other nodes' IPs on a multi-node cluster until
  # the next reconcile.
  #
  # Why the policy matters at all: externalIPs hand node:80/443 to kube-proxy,
  # and under the default `Cluster` policy kube-proxy masquerades every external
  # client to the node's own address BEFORE Traefik sees it, which silently
  # falsifies the trustedIPs reasoning immediately below. `Local` is safe
  # because Traefik is a DaemonSet — every eligible node has a local endpoint,
  # so there is nothing for kube-proxy to drop. Until the first reconcile lands,
  # this Service has no externalIPs and external traffic arrives via hostPort,
  # which preserves the client IP on its own.
  #
  # additionalArguments[0..1] — entryPoint.forwardedHeaders.trustedIPs —
  # list of CIDRs Traefik TRUSTS to set X-Forwarded-* on incoming
  # connections. With our DaemonSet+hostPort layout Traefik IS the
  # perimeter (no LB in front); external clients connect directly to
  # the node's :80/:443 via DNAT and — GIVEN the externalTrafficPolicy
  # above — Traefik's connection-remote-addr reflects the real client
  # IP. We therefore set trustedIPs to
  # 127.0.0.1/32 (loopback only) to strip any attacker-supplied XFF
  # before it reaches ForwardAuth Middlewares — operators behind an
  # external L4/L7 load balancer must add their LB CIDR in an overlay
  # or the LB would be misidentified as the source IP by CrowdSec.
  #
  # NOTE: inline `# ...` comments INSIDE the backslash-continued helm
  # command silently truncate it (the comment terminates the logical
  # statement and every flag after it leaks out as a separate top-level
  # command, e.g. `--set: command not found`). All design commentary
  # belongs above this block, not interleaved between --set flags.
  # ── Delayed start: wait for egress before Traefik loads its plugins ──
  #
  # Traefik fetches its Yaegi plugins from plugins.traefik.io at PROCESS START
  # and, if any one fails, disables the WHOLE plugin subsystem and keeps
  # serving. Every router with a plugin middleware is then dropped, including
  # platform-ingress, so admin.<apex> and tenant.<apex> return a bare 404 while
  # pods look Ready and certs look valid. On a node REBOOT the network is
  # routinely not up yet when Traefik starts, which is exactly how production
  # went down.
  #
  # A persisted plugin cache does NOT help: measured against traefik v3.7.6
  # with both archives already in /plugins-storage and no network, Traefik
  # still calls the registry unconditionally. So the only cheap fix is to not
  # start until the registry is reachable.
  #
  # Bounded on purpose: after ~5 min we give up and start anyway. Routers
  # without plugin middlewares (webmail, longhorn UI) then still serve, and the
  # traefik-plugin-guard CronJob recycles the pod once egress returns. Blocking
  # forever would trade a partial outage for a total one.
  #
  # Image is the one the platform CronJobs already use, so a reboot needs no
  # new pull (IfNotPresent + already cached) — a fresh image here would need
  # the very network we are waiting for.
  local traefik_values="/tmp/insula-traefik-values.$$.yaml"
  # shellcheck disable=SC2064
  trap "rm -f '${traefik_values}'" RETURN
  cat > "${traefik_values}" <<'TRAEFIKVALUES'
# JSON access log to stdout. Required by the CrowdSec agent DaemonSet
# (k8s/base/crowdsec-agent/daemonset.yaml): the http-probing and
# http-crawl-non_statics scenarios are RATE detectors over HTTP access logs,
# so with logging off they can never fire — the agent would run, parse
# nothing, and report healthy.
#
# It is also the only per-request record the platform keeps. Without it there
# is no source IP, path or user-agent for any request anywhere: tracing who
# was hitting a broken route was impossible for exactly this
# reason.
#
# `keepingRequestHeaders` is deliberately narrow — User-Agent is needed by the
# crawler whitelists (verified-crawler rDNS check), Referer is useful for
# triage. No cookies, no Authorization: this log is read by a DaemonSet and
# lands in node-local files.
accessLog:
  # REQUIRED. The chart renders every --accesslog* argument inside
  # `{{- if .enabled }}`; without it the keys below are silently ignored and
  # Traefik writes no access log at all — which is how every install shipped
  # until this line existed (the values looked complete, the DaemonSet had no
  # --accesslog flag, /var/log/traefik stayed empty).
  enabled: true
  # Written to a host FILE, not stdout, and deliberately so.
  #
  # The kubelet wraps every stdout line in the CRI envelope
  # (`<rfc3339> stdout F <payload>`, verified on a live node), and
  # the crowdsecurity/traefik parser expects bare JSON. Tailing /var/log/pods
  # would hand it prefixed lines, every parse would fail, and the agent would
  # sit there Ready and detecting nothing — the exact failure this feature is
  # meant to close.
  #
  # Rotation: Traefik reopens the file on SIGUSR1 and does not rotate itself.
  # 2026.9.9/0002 installs a logrotate fragment for it, because an ingress
  # access log that fills the node's disk is a worse outage than the scanning
  # it detects.
  filePath: /var/log/traefik/access.log
  format: json
  # NO statusCodes filter, deliberately. It is tempting to keep only 4xx/5xx
  # since reconnaissance shows up as 404s — but http-crawl-non_statics counts
  # NON-STATIC requests, which are overwhelmingly 200s. Filtering to errors
  # would leave that scenario permanently unable to fire while everything
  # looked correctly configured.
  #
  # Volume is not a concern at this scale: production serves ~18k requests/day,
  # so a ~400-byte JSON line each is ~7MB/day, rotated by the kubelet.
  fields:
    headers:
      defaultMode: drop
      names:
        User-Agent: keep
        Referer: keep
metrics:
  prometheus:
    # Latency histogram buckets, in seconds. Traefik's default is
    # "0.1,0.3,1.2,5.0" — four buckets, with a 900ms-wide gap between 0.3 and
    # 1.2 that swallows the entire range anyone actually sets a latency
    # objective in. A p95 landing anywhere in that gap is reported as a linear
    # interpolation across it, so the Monitoring → SLOs page showed numbers
    # like "615ms" that were arithmetic, not measurement (production,
    # 36 of 39 requests ≤0.3s and 39 ≤1.2s produced exactly that).
    #
    # This set is a strict SUPERSET of the default. Keeping 0.3 and 1.2 means
    # every existing query and SLO rule evaluates identically on a cluster
    # before and after the 2026.9.18/0002 host-migration — a bucket edge that
    # disappeared would select no series and silently stop firing.
    #
    # Cost is bounded: buckets multiply the ENTRYPOINT histogram (2
    # entrypoints, fixed) and the per-service one, which the monitoring scrape
    # config keeps only for the fixed set of platform/mail services.
    buckets: "0.05,0.1,0.25,0.3,0.5,1,1.2,2.5,5,10"
    # Per-ROUTER request counters. The HTTPS availability rules subtract the
    # 5xx of tenants already reported down (backend monitoring/rules.ts), and
    # only router metrics can see them: Traefik counts per-service metrics on
    # each backend server's proxy, so a route with no ready backend (its
    # tenant's server is down) answers 503 without any per-service count.
    # The router families cost scrape size only: the monitoring scrape config
    # drops all but traefik_router_requests_total, and vmsingle stores only
    # its 5xx, summed per route.
    addRoutersLabels: true
# Traefik needs a writable host path for the access log above, and the
# CrowdSec agent DaemonSet mounts the same path read-only. Both are
# DaemonSets, so they are always co-located on a node.
#
# Without this the accessLog.filePath simply fails to open and Traefik logs a
# warning at start — the access log would be silently absent and every HTTP
# scenario would sit idle. The chain is only as good as its weakest mount.
# ★ `deployment.additionalVolumes` + `additionalVolumeMounts`, NOT the
# chart's top-level `volumes:`.
#
# That key supports `secret` and `configMap` ONLY. A `type: hostPath` entry
# renders the container's volumeMOUNT and no volume at all, so the DaemonSet
# references a volume nobody declared and the API server rejects the whole
# object:
#
#   DaemonSet.apps "traefik" is invalid:
#     spec.template.spec.initContainers[0].volumeMounts[0].name:
#     Not found: "traefik-access-log"
#
# Every FRESH install died there. Existing clusters already had Traefik
# installed, so nothing surfaced it until a cluster was rebuilt from
# scratch.
#
# The same key also hardcodes `readOnly: true` on the mount it renders — so
# even had the volume existed, Traefik would have been handed a read-only
# directory to write its access log into, which is exactly the failure the
# init container below exists to prevent.
additionalVolumeMounts:
  - name: traefik-access-log
    mountPath: /var/log/traefik
deployment:
  additionalVolumes:
    - name: traefik-access-log
      hostPath:
        path: /var/log/traefik
        type: DirectoryOrCreate
    # Insula's ModSecurity plugin source. install_traefik creates the ConfigMap
    # before this install; Flux owns it afterwards
    # (k8s/base/traefik/kustomization.yaml).
    - name: traefik-plugin-modsecurity
      configMap:
        name: traefik-plugin-modsecurity
  initContainers:
    # Both run curlimages/curl — busybox sh, mkdir, chown and curl, which is all
    # they need — not alpine/k8s, whose kubectl/helm/eksctl/aws-cli/Python
    # brought critical CVEs to two shell lines. Same image as the platform's
    # HTTP-probe init containers (security/components.yaml `curl`). Existing
    # clusters: host-migration 2026.12.9/0002.
    #
    # The mount alone is NOT enough, verified on a live node.
    #
    # The kubelet creates a hostPath directory as root:root 0755, and Traefik
    # runs as uid 65532 with a read-only rootfs. It therefore cannot create
    # access.log inside it, and — critically — it does not treat that as fatal:
    #
    #   WRN Unable to create access logger
    #       error="...open /var/log/traefik/access.log: permission denied"
    #
    # Traefik then starts, serves traffic and reports Ready with no access log
    # at all, so the CrowdSec agent tails a file that never appears and detects
    # nothing while looking perfectly healthy. An init container fixes the
    # ownership per pod, which means every node gets it — including nodes added
    # to the cluster later, which a host-side mkdir in this script would miss.
    - name: prepare-access-log
      image: curlimages/curl:8.24.0
      imagePullPolicy: IfNotPresent
      securityContext:
        # Root is required to chown a root-owned directory, and nothing less
        # will do. It is scoped as tightly as the job allows: two capabilities,
        # a read-only rootfs, no privilege escalation, and a single chown.
        runAsUser: 0
        runAsNonRoot: false
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities:
          drop: ["ALL"]
          add: ["CHOWN", "DAC_OVERRIDE"]
      resources:
        requests:
          cpu: 10m
          memory: 16Mi
        limits:
          memory: 64Mi
      volumeMounts:
        - name: traefik-access-log
          mountPath: /var/log/traefik
      command:
        - /bin/sh
        - -c
        # chown only, never `install -d` or chmod: changing the MODE of a
        # directory owned by someone else additionally needs CAP_FOWNER, and
        # the kubelet already creates it 0755, which is what we want.
        - |
          set -eu
          mkdir -p /var/log/traefik
          chown 65532:65532 /var/log/traefik
    - name: wait-for-plugin-registry
      image: curlimages/curl:8.24.0
      imagePullPolicy: IfNotPresent
      securityContext:
        runAsNonRoot: true
        runAsUser: 65532
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities:
          drop: ["ALL"]
      resources:
        requests:
          cpu: 10m
          memory: 32Mi
        limits:
          memory: 128Mi
      command:
        - /bin/sh
        - -c
        - |
          set -u
          tries=0
          max=60
          until curl -fsS --max-time 5 -o /dev/null https://plugins.traefik.io/public/; do
            tries=$((tries + 1))
            if [ "$tries" -ge "$max" ]; then
              echo "wait-for-plugin-registry: still unreachable after $tries tries - starting anyway; traefik-plugin-guard will recycle if plugins fail" >&2
              exit 0
            fi
            echo "wait-for-plugin-registry: plugins.traefik.io unreachable (try $tries/$max) - waiting"
            sleep 5
          done
          echo "wait-for-plugin-registry: registry reachable after $tries retries"
# The ModSecurity plugin is LOCAL: Traefik interprets the files mounted from
# the traefik-plugin-modsecurity volume above instead of downloading it.
# moduleName and mountPath come from MODSECURITY_PLUGIN_MODULE (--set below).
# CrowdSec stays a catalog plugin, which is why wait-for-plugin-registry is
# still needed.
experimental:
  localPlugins:
    modsecurity:
      type: localPath
      volumeName: traefik-plugin-modsecurity
TRAEFIKVALUES

  # The plugin's source must exist before the DaemonSet that mounts it, or every
  # Traefik pod waits in ContainerCreating and this install never gets Ready.
  # Same three files, same name, as the Flux-generated ConfigMap, so Flux
  # adopts it unchanged. Its content hash goes on the pod template: Traefik
  # reads plugin source only at startup, and a changed hash is what rolls the
  # DaemonSet when a later host-migration ships new source.
  # A repo checkout and the platform-ops binary carry k8s/ beside scripts/;
  # --remote copies just this directory next to the flattened /tmp/bootstrap.sh.
  local modsec_src="" modsec_dir modsec_sha
  for modsec_dir in "${BOOTSTRAP_SCRIPT_DIR}/../k8s/base/traefik/plugins/modsecurity" \
                    "${BOOTSTRAP_SCRIPT_DIR}/k8s/base/traefik/plugins/modsecurity"; do
    if [[ -r "${modsec_dir}/modsecurity.go" ]]; then modsec_src="$modsec_dir"; break; fi
  done
  [[ -n "$modsec_src" ]] || error "ModSecurity plugin source (k8s/base/traefik/plugins/modsecurity) not found beside bootstrap.sh — run from a repo checkout, with --remote, or via the platform-ops binary."
  kubectl create namespace traefik --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  kubectl -n traefik create configmap traefik-plugin-modsecurity \
    --from-file=modsecurity.go="${modsec_src}/modsecurity.go" \
    --from-file=go.mod="${modsec_src}/go.mod" \
    --from-file=.traefik.yml="${modsec_src}/.traefik.yml" \
    --dry-run=client -o json \
    | jq '.metadata.annotations["kustomize.toolkit.fluxcd.io/prune"] = "disabled"
          | .metadata.labels = {"app.kubernetes.io/name": "traefik-plugin-modsecurity",
                                "app.kubernetes.io/part-of": "hosting-platform",
                                "app.kubernetes.io/component": "traefik"}' \
    | kubectl apply -f - >/dev/null
  modsec_sha="$(kubectl -n traefik get configmap traefik-plugin-modsecurity -o json \
    | jq -S -c .data | sha256sum | awk '{print $1}')"
  [[ "$modsec_sha" =~ ^[0-9a-f]{64}$ ]] || { error "could not hash the traefik-plugin-modsecurity ConfigMap"; return 1; }

  # Memory bounds (the DaemonSet was OOM-killed on two nodes of a production
  # cluster 9 s apart by a webmail page loading dozens of images at once — see
  # k8s/base/traefik/middlewares-global.yaml for the measurements).
  #   * limits.memory 1Gi — the chart derives GOMEMLIMIT as 90% of it. At
  #     512Mi a node had ~300 MiB above its plugin baseline for every response
  #     in flight; one client's burst used all of it.
  #   * http2.maxConcurrentStreams 100 on both entrypoints (Traefik default
  #     250) — the per-connection ceiling nginx (128) and HAProxy (100) use,
  #     and what browsers need. It bounds ONE connection; a client that opens
  #     more is bounded by the per-response cost the compress allowlist keeps
  #     small, not by this.
  # Existing clusters get both from host-migration 2026.10.11/0001.
  #
  # priorityClassName system-node-critical, like the other host-agent
  # DaemonSets (k8s/base/priority-classes.yaml). Without it Traefik ran at
  # tenant-default (0): on a production node that ran short of disk the
  # kubelet evicted Traefik first, as if it were a tenant pod, and then refused
  # its replacement 8 times until the pressure cleared. The kubelet never evicts a
  # critical pod and admits one under pressure. Existing clusters get it from
  # host-migration 2026.12.6/0002.
  local traefik_chart
  traefik_chart="$(fetch_pinned_chart traefik/traefik "${TRAEFIK_CHART_VERSION}")" || error "Could not fetch a verified traefik/traefik chart ${TRAEFIK_CHART_VERSION} — see above."
  helm_cmd upgrade --install traefik "${traefik_chart}" \
    -f "${traefik_values}" \
    --namespace traefik \
    --create-namespace \
    --version "${TRAEFIK_CHART_VERSION}" \
    --set deployment.kind=DaemonSet \
    --set priorityClassName=system-node-critical \
    --set updateStrategy.type=RollingUpdate \
    --set updateStrategy.rollingUpdate.maxUnavailable=1 \
    --set updateStrategy.rollingUpdate.maxSurge=0 \
    --set 'ports.web.hostPort=80' \
    --set 'ports.websecure.hostPort=443' \
    --set service.spec.type=ClusterIP \
    --set providers.kubernetesCRD.enabled=true \
    --set providers.kubernetesCRD.allowCrossNamespace=true \
    --set providers.kubernetesCRD.allowExternalNameServices=true \
    --set providers.kubernetesIngress.enabled=true \
    --set providers.kubernetesIngress.ingressClass=traefik \
    --set providers.kubernetesIngress.labelSelector="acme.cert-manager.io/http01-solver=true" \
    --set "experimental.plugins.crowdsec.moduleName=${CROWDSEC_PLUGIN_MODULE}" \
    --set "experimental.plugins.crowdsec.version=${CROWDSEC_PLUGIN_VERSION}" \
    --set "experimental.localPlugins.modsecurity.moduleName=${MODSECURITY_PLUGIN_MODULE}" \
    --set "experimental.localPlugins.modsecurity.mountPath=/plugins-local/src/${MODSECURITY_PLUGIN_MODULE}" \
    --set-string "deployment.podAnnotations.insula\\.host/modsecurity-plugin-sha256=${modsec_sha}" \
    ${CORAZA_PLUGIN_MODULE:+--set "experimental.plugins.coraza.moduleName=${CORAZA_PLUGIN_MODULE}"} \
    ${CORAZA_PLUGIN_VERSION:+--set "experimental.plugins.coraza.version=${CORAZA_PLUGIN_VERSION}"} \
    --set 'volumes[0].name=crowdsec-bouncer-key' \
    --set 'volumes[0].mountPath=/var/run/secrets/crowdsec' \
    --set 'volumes[0].type=secret' \
    --set 'additionalArguments[0]=--entryPoints.web.forwardedHeaders.trustedIPs=127.0.0.1/32' \
    --set 'additionalArguments[1]=--entryPoints.websecure.forwardedHeaders.trustedIPs=127.0.0.1/32' \
    --set 'additionalArguments[2]=--entryPoints.web.http2.maxConcurrentStreams=100' \
    --set 'additionalArguments[3]=--entryPoints.websecure.http2.maxConcurrentStreams=100' \
    --set resources.requests.cpu=50m \
    --set resources.requests.memory=128Mi \
    --set resources.limits.memory=1Gi \
    --set 'affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].key=insula.host/ingress-mode' \
    --set 'affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].operator=NotIn' \
    --set 'affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].values[0]=none' \
    --set 'affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[1].key=insula.host/exposure' \
    --set 'affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[1].operator=NotIn' \
    --set 'affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[1].values[0]=private' \
    --wait \
    --timeout 300s

  log "Traefik v3 Ingress Controller installed."

  # A transient plugin-download failure disables ALL plugins and silently
  # 404s both panels — check and recycle before anything downstream depends
  # on ingress working. Non-fatal on its own: the warning names the cause so
  # verify_install's panel probe is not misread as a TLS problem.
  ensure_traefik_plugins_loaded "post-install" || true

  ensure_traefik_cni_portmap "post-install"
}

# CNI portmap chain self-test (Calico+CNI portmap race mitigation,
# ): occasionally the local node's `nat CNI-HOSTPORT-DNAT`
# chain is missing the rule for the Traefik DS pod's :80/:443 hostPort
# binding — Calico Felix's dataplane refresh can win the install race
# over CNI portmap, leaving external :80/:443 traffic on that node
# Connection-refused even though the pod is Running. Detected on
# staging.example.test and on testing.example.test
# — once after install_traefik (fresh cluster) and a second
# time after Flux reconciled with image-pin updates that rolled the
# Traefik DaemonSet pod.
#
# Detection: grep for a "tcp dport 80 ... dnat to <pod>:8000" rule in
# the local nft nat table. If absent, recycle the local Traefik pod
# ONCE — that re-runs CNI portmap during the new pod's network setup
# and reliably installs the chain.
#
# Called from:
#   - install_traefik (immediately after Helm --wait returns Ready)
#   - verify_install   (after Flux's first reconcile, which can roll
#                       the Traefik DS pod and drop the chain a second
#                       time)
# Traefik plugin-load self-test + recycle.
#
# Traefik downloads its plugins from plugins.traefik.io at STARTUP, and if ANY
# single plugin fails to download it disables the WHOLE plugin subsystem:
#
#   INF Loading plugins... plugins=["modsecurity","crowdsec"]
#   ERR Plugins are disabled because an error has occurred.
#       unable to install plugin crowdsec: … context deadline exceeded
#
# Traefik then keeps serving, but every router whose middleware is a plugin is
# dropped as "invalid middleware type" — including platform-ingress, which
# carries BOTH panels. The cluster comes up with a working API, healthy pods,
# valid certs, and 404 on admin.<apex> and tenant.<apex>. Nothing self-heals:
# plugins are only installed at process start, so it stays broken until someone
# restarts the pod.
#
# Seen on a fresh install: a single transient timeout fetching the
# crowdsec plugin left the operator with no admin panel, and bootstrap's own
# verify_install blamed TLS ("cert-manager has NOT issued a real cert yet")
# because the panel probe simply 404'd.
#
# Detection is the log marker; the remedy is a pod recycle, which re-runs the
# download. Bounded retries — a persistent failure (no egress to
# plugins.traefik.io) must report itself rather than loop.
TRAEFIK_PLUGIN_FAIL_MARKER='Plugins are disabled because an error has occurred'
TRAEFIK_PLUGIN_MAX_ATTEMPTS="${TRAEFIK_PLUGIN_MAX_ATTEMPTS:-3}"

# Prints the Traefik logs for the plugin check. Split out so the test harness
# can stub it without stubbing kubectl itself.
traefik_plugin_logs() {
  kubectl -n traefik logs -l app.kubernetes.io/name=traefik --tail=200 2>/dev/null || true
}

ensure_traefik_plugins_loaded() {
  local phase="${1:-post-install}"
  local attempt=1 logs

  # WAIT for Traefik to actually say something before judging it.
  #
  # This used to `return 0` the moment the log was empty, which made the check
  # a no-op on exactly the run it exists for: Helm's --wait returns as soon as
  # the pod is Ready, so post-install fires while Traefik has not yet written
  # its "Loading plugins…" line. Observed on the fresh DEV bootstrap
  # — "no Traefik logs yet — skipping (attempt 1)" at 12:50:33,
  # and the plugin subsystem then died at 12:57:39, seven minutes later,
  # unnoticed. Poll for the startup marker instead; only give up (and pass)
  # if Traefik never logs at all, which is a different failure that the
  # rollout gates already cover.
  local waited=0
  while [ "$waited" -lt "${TRAEFIK_PLUGIN_LOG_WAIT_S:-120}" ]; do
    logs="$(traefik_plugin_logs)"
    [ -n "$logs" ] && break
    sleep 5
    waited=$((waited + 5))
  done

  while [ "$attempt" -le "$TRAEFIK_PLUGIN_MAX_ATTEMPTS" ]; do
    logs="$(traefik_plugin_logs)"

    if [ -z "$logs" ]; then
      warn "  traefik plugin check (${phase}): no Traefik logs yet — skipping (attempt ${attempt})"
      return 0
    fi

    if ! grep -qF "$TRAEFIK_PLUGIN_FAIL_MARKER" <<<"$logs"; then
      log "  traefik plugins loaded OK (${phase})."
      return 0
    fi

    warn "  Traefik disabled ALL plugins (${phase}, attempt ${attempt}/${TRAEFIK_PLUGIN_MAX_ATTEMPTS}) — the admin/tenant panels would 404."
    if [ "$attempt" -ge "$TRAEFIK_PLUGIN_MAX_ATTEMPTS" ]; then
      break
    fi
    # Recycle: plugin install only happens at process start, so a new pod is
    # the only way to retry the download.
    kubectl -n traefik delete pod -l app.kubernetes.io/name=traefik --ignore-not-found >/dev/null 2>&1 || true
    kubectl -n traefik rollout status ds/traefik --timeout=180s >/dev/null 2>&1 || true
    attempt=$((attempt + 1))
  done

  warn "  Traefik plugin loading FAILED after ${TRAEFIK_PLUGIN_MAX_ATTEMPTS} attempts."
  warn "    Effect: routers using a plugin middleware (WAF, CrowdSec) are dropped,"
  warn "    so https://admin.<domain> and https://tenant.<domain> return 404."
  warn "    Cause: this node could not download the plugins from plugins.traefik.io."
  warn "    Check egress/DNS, then recycle: kubectl -n traefik delete pod -l app.kubernetes.io/name=traefik"
  return 1
}

# _hostport_open <port> — TCP-connect 127.0.0.1:<port> from this node.
#
# This, not a rule grep, is the arbiter for "is a hostPort actually wired". The
# portmap plugin's rules surface under several spellings — native nft
# (`tcp dport 80 … dnat to 10.42.x.y`), a dport SET when one pod publishes
# several ports (`tcp dport { 25, 465, 587, … }`), or xt-compat when programmed
# through iptables-nft — so any single grep both misses working nodes and, if
# loosened to the chain name, reports "present" for a node whose port is
# genuinely dead (CNI-HOSTPORT-DNAT is SHARED by Traefik, mail and SFTP). A
# connect answers the only question that matters and cannot be spelled wrong.
_hostport_open() {
  timeout 5 bash -c "exec 3<>/dev/tcp/127.0.0.1/${1}" 2>/dev/null
}

# ensure_hostport_dnat <caller> <human-name> <namespace> <selector> <port>
#
# The CNI portmap plugin occasionally fails to hook a pod's hostPort chain — the
# jump into CNI-HOSTPORT-DNAT is simply absent, so the node ACCEPTS the packet
# (the firewall allows the port) and then RSTs it: `Connection refused` from
# outside, while the pod is Running, Ready and listening. Recreating the pod
# makes CNI re-run ADD and install the chain.
#
# Measured on a fresh dual-stack install: CNI-HOSTPORT-DNAT carried
# jumps for the mail ports and 80/443 but NONE for 23022, so SFTP was dead
# cluster-wide from first boot. Only Traefik had a self-heal; the SFTP gateway
# published a hostPort with no such protection. Recreating its pod added
# `tcp dport 23022 … jump CNI-DN-…` and files.<apex>:23022 answered SSH-2.0-Go.
ensure_hostport_dnat() {
  local caller="${1:-unknown}" human="${2:-workload}" ns="${3:-}" selector="${4:-}" port="${5:-}"
  [[ -n "$ns" && -n "$selector" && -n "$port" ]] || return 0
  if _hostport_open "$port"; then
    return 0
  fi
  log "CNI portmap self-test (${caller}): ${human} hostPort :${port} is not answering on this node — recycling the local pod to force a CNI portmap install."
  local local_pod
  local_pod=$(kubectl --kubeconfig="$KUBECONFIG" -n "$ns" get pod \
    -l "$selector" \
    --field-selector "spec.nodeName=${K8S_NODE_NAME}" \
    -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
  if [[ -z "$local_pod" ]]; then
    warn "  no local ${human} pod found via field-selector spec.nodeName=${K8S_NODE_NAME}; check its rollout state"
    return 0
  fi
  kctl -n "$ns" delete pod "$local_pod" --grace-period=10 >/dev/null 2>&1 || true
  # 120s: the graceful delete alone burns 10s, then schedule -> (possible image
  # pull) -> container start -> CNI ADD. A tighter window made this warn on
  # nodes whose chain appeared moments later.
  local _w
  for _w in $(seq 1 60); do
    if _hostport_open "$port"; then
      log "  ${human} hostPort :${port} answering on attempt $_w (after $((_w * 2))s)."
      return 0
    fi
    sleep 2
  done
  warn "  ${human} hostPort :${port} still not answering $((_w * 2))s after recycling the local pod."
  warn "  This blocks external :${port} on THIS node only (hostPort DNAT); the cluster is otherwise fine."
  warn "  Investigate from this node:"
  warn "    kubectl -n ${ns} get pod -o wide --field-selector spec.nodeName=${K8S_NODE_NAME} -l ${selector}"
  warn "    nft list chain ip nat CNI-HOSTPORT-DNAT   # a jump for dport ${port} must be present"
  warn "  Then recycle again: kubectl -n ${ns} delete pod -l ${selector} --field-selector spec.nodeName=${K8S_NODE_NAME}"
}

# Back-compat wrapper — Traefik's :80. Callers predate the generalisation.
ensure_traefik_cni_portmap() {
  ensure_hostport_dnat "${1:-unknown}" "Traefik" "traefik" "app.kubernetes.io/name=traefik" 80
}

# Generate / load the per-cluster CrowdSec bouncer key and ensure it
# exists as a K8s Secret in BOTH the crowdsec namespace (consumed by
# the CrowdSec Deployment via BOUNCER_KEY_traefik env) AND the traefik
# namespace (mounted into the Traefik pod at /var/run/secrets/crowdsec/
# for the bouncer plugin's crowdsecLapiKeyFile).
#
# Idempotent: if the Secret already exists in either namespace, the
# existing value is preserved. Re-running bootstrap doesn't rotate the
# key. Operators rotating the key should delete both Secrets and
# re-run; the CrowdSec Deployment will re-register the bouncer on
# next pod start.
# CrowdSec log-processing AGENT credentials.
#
# The agent DaemonSet (k8s/base/crowdsec/agent-daemonset.yaml) registers to the
# LAPI with a machine username/password. Generated here rather than relying on
# the container's auto-register so the credential is stable across pod restarts
# and reproducible on re-run — an agent that re-registers under a new machine
# name on every restart leaves orphaned machines in the LAPI.
#
# The DaemonSet references this Secret by name, so a missing Secret leaves the
# pod Pending with FailedMount. That is intentional: the alternative is an
# agent that starts, cannot authenticate, and reports healthy while shipping
# no alerts.
generate_crowdsec_agent_credentials() {
  local secret_name="crowdsec-agent-credentials"
  local user pass
  if kctl get secret -n platform-system "${secret_name}" >/dev/null 2>&1; then
    log "CrowdSec agent credentials already exist, reusing."
    return 0
  fi
  log "Generating CrowdSec agent credentials..."
  # The password is 32 bytes of urandom, same shape as the bouncer key above.
  user="insula-agent"
  pass=$(head -c 32 /dev/urandom | base64 | tr -d '/+=' | head -c 40)
  # Written to BOTH namespaces, with the same values in each.
  #
  #  - platform-system: the agent DaemonSet lives there, because the crowdsec
  #    namespace enforces Pod Security `baseline`, which forbids the hostPath
  #    it needs to read Traefik's access log.
  #  - crowdsec: the LAPI reads the same credentials to CREATE the machine.
  #    Its entrypoint runs `cscli machines add "$AGENT_USERNAME"` whenever
  #    AGENT_USERNAME and AGENT_PASSWORD are both set.
  #
  # Both are required. Without the LAPI copy the machine is never registered
  # and the agent authenticates as something that does not exist — while
  # staying up and reporting healthy. Secrets are namespace-scoped, so there is
  # no way to share one object across the two.
  #
  # The name is a WHOLE machine name, not a prefix: the LAPI registers exactly
  # one machine and the agent must present exactly that name, so every node's
  # agent shares this identity. The cost is that `cscli machines list` shows
  # one row for the whole fleet and heartbeats merge, so a single dead agent on
  # a multi-node cluster does not stand out. Per-node identity needs LAPI
  # auto-registration, which the image does not expose — tracked as ROADMAP R31.
  kctl create namespace platform-system >/dev/null 2>&1 || true
  kctl create namespace crowdsec >/dev/null 2>&1 || true
  local ns
  for ns in platform-system crowdsec; do
    kctl create secret generic "${secret_name}" -n "${ns}" \
      --from-literal=username="${user}" \
      --from-literal=password="${pass}" >/dev/null
  done
}

generate_crowdsec_bouncer_key() {
  local secret_name="crowdsec-bouncer-key"
  local key_value
  # Reuse existing key from either namespace if present.
  if kctl get secret -n crowdsec "${secret_name}" >/dev/null 2>&1; then
    log "CrowdSec bouncer key already exists in crowdsec namespace, reusing."
    key_value=$(kctl get secret -n crowdsec "${secret_name}" -o jsonpath='{.data.bouncer-key}' | base64 -d)
  elif kctl get secret -n traefik "${secret_name}" >/dev/null 2>&1; then
    log "CrowdSec bouncer key found in traefik namespace, copying to crowdsec."
    key_value=$(kctl get secret -n traefik "${secret_name}" -o jsonpath='{.data.bouncer-key}' | base64 -d)
  else
    log "Generating new CrowdSec bouncer key..."
    # 32-byte URL-safe random — same shape CrowdSec's `cscli bouncers
    # add` uses internally. Operators can rotate by deleting both
    # secrets + re-running.
    key_value=$(head -c 32 /dev/urandom | base64 | tr -d '/+=' | head -c 40)
  fi

  # Materialise in both namespaces. Wait until each namespace exists
  # (crowdsec/ kustomization may not have applied yet).
  for ns in crowdsec traefik; do
    if ! kctl get ns "${ns}" >/dev/null 2>&1; then
      kctl create namespace "${ns}" >/dev/null
    fi
    # CRITICAL: key name is `bouncer-key` (not `traefik-bouncer-key`).
    # Traefik's chart mounts the Secret with no `items:` projection, so
    # files inside /var/run/secrets/crowdsec/ are named after the Secret
    # data key. The Middleware spec's crowdsecLapiKeyFile reads
    # `/var/run/secrets/crowdsec/bouncer-key` — they MUST match exactly,
    # otherwise the bouncer fails to load its key at startup and the
    # plugin fails open (silent CrowdSec bypass).
    kctl create secret generic "${secret_name}" \
      --namespace "${ns}" \
      --from-literal=bouncer-key="${key_value}" \
      --dry-run=client -o yaml | kctl apply -f -
  done
  log "CrowdSec bouncer key Secret applied to crowdsec + traefik namespaces."
}

# Platform-api uses its own pre-registered bouncer key so the admin
# UI's periodic decision-listing calls show up as a SINGLE bouncer
# entry ("platform-api") in `cscli bouncers list` instead of one per
# (pod IP, pod restart) tuple under the shared Traefik key. Without
# this, every platform-api pod restart leaves a stale `traefik@<ip>`
# entry behind (CrowdSec auto-creates an entry per unique source IP
# when a key isn't pre-mapped to a name).
#
# Idempotent: re-runs reuse the existing Secret + skip the cscli
# bouncers add when the bouncer name is already registered.
#
# Ordering: MUST run after the crowdsec namespace exists AND after
# the CrowdSec pod is Ready (we exec into it to call cscli). Called
# from install_phase3 after install_crowdsec_via_flux finishes, or
# operators can re-run `bash scripts/bootstrap.sh --resume-from-phase3`
# on existing clusters to backfill the Secret + registration.
generate_platform_api_bouncer_key() {
  local secret_name="platform-api-bouncer-key"
  local bouncer_name="platform-api"
  if ! kctl get ns crowdsec >/dev/null 2>&1; then
    log "crowdsec namespace missing — skipping platform-api bouncer key (will retry on next bootstrap run)."
    return 0
  fi

  # Lock to prevent concurrent bootstrap runs from racing on the
  # Secret-vs-cscli registration (race could leave the Secret holding
  # one key while CrowdSec's DB holds another — silent 403 from the
  # 5-min cached LAPI calls). flock /tmp/<file> is local to the
  # bootstrap host; concurrent bootstraps on the SAME node will
  # serialize cleanly. Concurrent bootstraps across DIFFERENT operator
  # workstations is an out-of-scope coordination problem (operators
  # should coordinate; this is bootstrap, not regular ops).
  exec 9>/tmp/.bootstrap-platform-api-bouncer.lock
  if ! flock -w 30 9; then
    log "WARN: could not acquire flock on platform-api bouncer key — skipping (concurrent bootstrap?)"
    return 0
  fi

  local key_value
  if kctl get secret -n crowdsec "${secret_name}" >/dev/null 2>&1; then
    log "Platform-api bouncer key Secret already exists, reusing."
    key_value=$(kctl get secret -n crowdsec "${secret_name}" -o jsonpath='{.data.bouncer-key}' | base64 -d)
  else
    log "Generating new platform-api bouncer key..."
    key_value=$(head -c 32 /dev/urandom | base64 | tr -d '/+=' | head -c 40)
    kctl create secret generic "${secret_name}" \
      --namespace crowdsec \
      --from-literal=bouncer-key="${key_value}" \
      --dry-run=client -o yaml | kctl apply -f -
  fi

  # Pre-register the bouncer in CrowdSec so the key maps to the name
  # "platform-api" instead of auto-creating per-source-IP entries.
  # Skip if CrowdSec pod isn't ready yet — operator can re-run.
  if ! kctl wait --for=condition=ready pod -n crowdsec -l app.kubernetes.io/name=crowdsec --timeout=10s >/dev/null 2>&1; then
    log "CrowdSec pod not ready — skipping cscli bouncers add (re-run bootstrap to backfill)."
    return 0
  fi

  # Atomic delete-then-add. We can't trust `cscli bouncers list -o json`
  # parsing during a CrowdSec restart (empty/partial stdout) and we
  # can't trust `cscli bouncers add` to be idempotent (it errors on
  # name conflict, AND its --key flag was observed to silently ignore
  # the provided value when run via `kubectl exec` — switched to the
  # short `-k` form which works reliably).
  #
  # The delete-then-add pattern guarantees the Secret's key value
  # ALWAYS matches the registered key. The `delete` 2>/dev/null
  # swallows "bouncer not found" on first run. The `add -k` writes
  # OUR key (not a randomly-generated one).
  kctl exec -n crowdsec deploy/crowdsec -- cscli bouncers delete "${bouncer_name}" >/dev/null 2>&1 || true
  if kctl exec -n crowdsec deploy/crowdsec -- cscli bouncers add "${bouncer_name}" -k "${key_value}" >/dev/null 2>&1; then
    log "Platform-api bouncer pre-registered in CrowdSec as '${bouncer_name}'."
  else
    log "WARN: cscli bouncers add ${bouncer_name} failed. Platform-api will fall back to the shared Traefik key (legacy auto-registration behavior)."
  fi
}

install_cert_manager() {
  if kctl get deployment -n cert-manager cert-manager &>/dev/null 2>&1; then
    log "cert-manager already installed, skipping."
    return 0
  fi

  log "Installing cert-manager..."
  helm_cmd repo add --force-update jetstack https://charts.jetstack.io 2>/dev/null || true
  helm_cmd repo update

  # global.priorityClassName system-cluster-critical (cert-manager's own
  # production advice): at tenant-default (0) the kubelet evicted its
  # cainjector before tenant pods when a production node ran short of disk.
  # A built-in class, so it exists before Flux applies the platform's own.
  # Existing clusters get it from host-migration 2026.12.6/0002.
  local cert_manager_chart
  cert_manager_chart="$(fetch_pinned_chart jetstack/cert-manager "${CERT_MANAGER_CHART_VERSION}")" || error "Could not fetch a verified jetstack/cert-manager chart ${CERT_MANAGER_CHART_VERSION} — see above."
  helm_cmd upgrade --install cert-manager "${cert_manager_chart}" \
    --namespace cert-manager \
    --create-namespace \
    --version "${CERT_MANAGER_CHART_VERSION}" \
    --set crds.enabled=true \
    --set global.priorityClassName=system-cluster-critical \
    --set prometheus.enabled=true \
    --wait \
    --timeout 300s

  local le_email="${ACME_EMAIL:-admin@${PLATFORM_DOMAIN}}"
  kctl apply -f - <<EOF
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-staging-http01
spec:
  acme:
    server: https://acme-staging-v02.api.letsencrypt.org/directory
    email: ${le_email}
    privateKeySecretRef:
      name: letsencrypt-staging-account-key
    solvers:
    - http01:
        ingress:
          # Traefik migration: cert-manager's HTTP-01 solver
          # spawns a short-lived legacy Ingress (networking.k8s.io/v1
          # API kind, not IngressRoute) to expose the /.well-known/acme-
          # challenge/ path during the ACME flow. Traefik with the
          # kubernetesCRD-only providers ignored that solver Ingress, so
          # the challenge was unreachable and certs never issued. We now
          # configure Traefik to additionally read class=traefik
          # Ingresses (narrowed via ingressClass filter + labelSelector
          # so non-cert-manager Ingresses are still ignored). Solver
          # ingressClassName flipped from nginx to traefik to match.
          # NOTE: prior revision wrapped "kind: Ingress" in backticks
          # inside this unquoted <<EOF heredoc; bash interpreted the
          # backticks as command substitution and emitted spurious
          # "kind:: command not found" stderr during cluster-issuer
          # apply. The kubectl apply still received the right body, but
          # log diffs became noisy. No backticks in heredoc bodies.
          ingressClassName: traefik
          # Solver Pods are short-lived Jobs spawned by cert-manager.
          # On clusters where servers carry the platform-managed
          # insula.host/server-only=true:NoSchedule taint
          # (single-server installs, or any cluster where workers don't
          # accept system Pods), the solver lacks the required
          # toleration and stays Pending — every Order hangs forever.
          # Caught on testing.example.test.
          podTemplate:
            spec:
              # Quota exemption: cert-manager creates the solver Pod in
              # the namespace of the Ingress being challenged — i.e. the
              # TENANT namespace for per-tenant certs. Tenant
              # ResourceQuotas are scoped to PriorityClass=tenant-default
              # (the globalDefault), so without an explicit class the
              # solver counts against the tenant's plan quota; a tenant
              # already at 100% of its memory quota can then never issue
              # or renew a certificate ("exceeded quota" PresentError,
              # challenge stuck pending). platform-tenant-overhead is
              # excluded by the quota scopeSelector — same pattern as
              # file-manager / snapshot / restore Pods. Mirrors
              # k8s/base/cert-manager/clusterissuer-letsencrypt-http01.yaml.
              # Caught on the testing cluster HTTPS scenario.
              priorityClassName: platform-tenant-overhead
              tolerations:
                - key: insula.host/server-only
                  operator: Equal
                  value: "true"
                  effect: NoSchedule
---
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-prod-http01
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: ${le_email}
    privateKeySecretRef:
      name: letsencrypt-prod-account-key
    solvers:
    - http01:
        ingress:
          # Traefik migration: cert-manager's HTTP-01 solver
          # spawns a short-lived legacy Ingress (networking.k8s.io/v1
          # API kind, not IngressRoute) to expose the /.well-known/acme-
          # challenge/ path during the ACME flow. Traefik with the
          # kubernetesCRD-only providers ignored that solver Ingress, so
          # the challenge was unreachable and certs never issued. We now
          # configure Traefik to additionally read class=traefik
          # Ingresses (narrowed via ingressClass filter + labelSelector
          # so non-cert-manager Ingresses are still ignored). Solver
          # ingressClassName flipped from nginx to traefik to match.
          # NOTE: prior revision wrapped "kind: Ingress" in backticks
          # inside this unquoted <<EOF heredoc; bash interpreted the
          # backticks as command substitution and emitted spurious
          # "kind:: command not found" stderr during cluster-issuer
          # apply. The kubectl apply still received the right body, but
          # log diffs became noisy. No backticks in heredoc bodies.
          ingressClassName: traefik
          # Solver Pods are short-lived Jobs spawned by cert-manager.
          # On clusters where servers carry the platform-managed
          # insula.host/server-only=true:NoSchedule taint
          # (single-server installs, or any cluster where workers don't
          # accept system Pods), the solver lacks the required
          # toleration and stays Pending — every Order hangs forever.
          # Caught on testing.example.test.
          podTemplate:
            spec:
              # Quota exemption: cert-manager creates the solver Pod in
              # the namespace of the Ingress being challenged — i.e. the
              # TENANT namespace for per-tenant certs. Tenant
              # ResourceQuotas are scoped to PriorityClass=tenant-default
              # (the globalDefault), so without an explicit class the
              # solver counts against the tenant's plan quota; a tenant
              # already at 100% of its memory quota can then never issue
              # or renew a certificate ("exceeded quota" PresentError,
              # challenge stuck pending). platform-tenant-overhead is
              # excluded by the quota scopeSelector — same pattern as
              # file-manager / snapshot / restore Pods. Mirrors
              # k8s/base/cert-manager/clusterissuer-letsencrypt-http01.yaml.
              # Caught on the testing cluster HTTPS scenario.
              priorityClassName: platform-tenant-overhead
              tolerations:
                - key: insula.host/server-only
                  operator: Equal
                  value: "true"
                  effect: NoSchedule
EOF

  # Optional custom ACME issuer (--acme-server). Points cert-manager at any ACME
  # directory instead of Let's Encrypt — a test CA (Pebble) for ephemeral/air-gapped
  # clusters, or an alternate real ACME endpoint. CLUSTER_ISSUER_NAME was pinned to
  # Wildcard-capable DNS-01 issuers, solved by the platform's own webhook
  # (ADR-058). Created here rather than shipped through Flux because they
  # carry the operator's ACME contact address, which is not knowable at
  # manifest-render time — the same reason k8s/base/cert-manager/ is not
  # imported into k8s/base/kustomization.yaml. The solver itself (APIService,
  # Service, serving cert, RBAC) DOES come from Flux; only these two objects
  # need the address. Existing clusters get them from platform-upgrade
  # migration 0009 instead.
  #
  # No credential Secret and no per-provider issuer: the webhook publishes the
  # challenge TXT through whichever DNS provider group the domain is bound to,
  # reading credentials the platform already holds.
  kctl apply -f - <<EOF
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-prod-dns01-insula
  labels:
    app.kubernetes.io/part-of: hosting-platform
    app.kubernetes.io/component: acme-webhook
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: ${le_email}
    privateKeySecretRef:
      name: letsencrypt-prod-dns01-insula-account
    solvers:
    - dns01:
        webhook:
          groupName: acme.insula.host
          solverName: insula-dns
          config: {}
---
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-staging-dns01-insula
  labels:
    app.kubernetes.io/part-of: hosting-platform
    app.kubernetes.io/component: acme-webhook
spec:
  acme:
    server: https://acme-staging-v02.api.letsencrypt.org/directory
    email: ${le_email}
    privateKeySecretRef:
      name: letsencrypt-staging-dns01-insula-account
    solvers:
    - dns01:
        webhook:
          groupName: acme.insula.host
          solverName: insula-dns
          config: {}
EOF

  # acme-custom-http01 at parse time, so every platform Certificate uses this issuer.
  # Same HTTP-01 solver as the LE issuers (ingressClassName traefik + server-only
  # toleration + quota-exempt priorityClass), so the REAL ACME issuance path runs,
  # just against a different CA. skipTLSVerify for a test CA whose API cert isn't
  # publicly trusted; caBundle to pin a private CA. (Future: a dns01 solver keyed off
  # an --acme-solver flag drives real DNS-01 LE issuance via a deployed PowerDNS API,
  # matching a production cluster — the issuer scaffold below is where that plugs in.)
  if [[ -n "${ACME_SERVER:-}" ]]; then
    local acme_tls_line=""
    if [[ "${ACME_SKIP_TLS_VERIFY:-false}" == "true" ]]; then
      acme_tls_line="    skipTLSVerify: true"
    elif [[ -n "${ACME_CA_FILE:-}" && -f "${ACME_CA_FILE}" ]]; then
      acme_tls_line="    caBundle: $(base64 -w0 < "${ACME_CA_FILE}")"
    fi
    kctl apply -f - <<EOF
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: acme-custom-http01
spec:
  acme:
    server: ${ACME_SERVER}
    email: ${le_email}
${acme_tls_line}
    privateKeySecretRef:
      name: acme-custom-account-key
    solvers:
    - http01:
        ingress:
          ingressClassName: traefik
          podTemplate:
            spec:
              priorityClassName: platform-tenant-overhead
              tolerations:
                - key: insula.host/server-only
                  operator: Equal
                  value: "true"
                  effect: NoSchedule
EOF
    log "cert-manager: custom ACME issuer 'acme-custom-http01' → ${ACME_SERVER} (skipTLSVerify=${ACME_SKIP_TLS_VERIFY:-false}, caBundle=$([[ -n "${ACME_CA_FILE:-}" ]] && echo yes || echo no))."
  fi

  log "cert-manager installed with Let's Encrypt issuers (email=${le_email})."
}

install_sealed_secrets() {
  if kctl get deployment -n kube-system sealed-secrets-controller &>/dev/null 2>&1; then
    log "Sealed Secrets already installed, skipping."
    return 0
  fi

  log "Installing Sealed Secrets..."
  # Repo migrated bitnami-labs -> bitnami org; the old GitHub Pages URL
  # 404s (Pages URLs don't redirect). --force-update is REQUIRED: a re-bootstrap of a
  # host that had a pre-migration install keeps the stale `sealed-secrets` repo pointing
  # at the dead bitnami-labs URL, and a plain `helm repo add` refuses to overwrite an
  # existing name (the error was being swallowed by `|| true`, leaving the 404 URL →
  # `repo update` fails → chart not found). --force-update always corrects the URL.
  helm_cmd repo add --force-update sealed-secrets https://bitnami.github.io/sealed-secrets 2>/dev/null || true
  helm_cmd repo update

  local sealed_secrets_chart
  sealed_secrets_chart="$(fetch_pinned_chart sealed-secrets/sealed-secrets "${SEALED_SECRETS_CHART_VERSION}")" || error "Could not fetch a verified sealed-secrets/sealed-secrets chart ${SEALED_SECRETS_CHART_VERSION} — see above."
  helm_cmd upgrade --install sealed-secrets "${sealed_secrets_chart}" \
    --namespace kube-system \
    --version "${SEALED_SECRETS_CHART_VERSION}" \
    --set fullnameOverride=sealed-secrets-controller \
    --wait \
    --timeout 300s

  log "Sealed Secrets controller installed."
}

# Longhorn's per-disk `storageReserved`, sized for the disk rather than as a
# flat percentage. MUST stay numerically identical to host-migration
# 2026.8.2/0002-longhorn-disk-reservation.sh — bootstrap sets it for a FRESH
# install, the migration converges EXISTING nodes, and the two disagreeing would
# make the value flap on every hourly converge.
# `scripts/test-longhorn-reservation.sh` runs both implementations over a table
# of disk sizes and fails if they ever diverge.
#
#   reserved = 10% of capacity   <- MUST track kubelet's eviction floor
#                                   (nodefs.available<10%, 50-memory-protection.yaml).
#                                   Reserve LESS and Longhorn schedules replicas into
#                                   space kubelet treats as its own reserve; the node
#                                   sits in permanent DiskPressure that eviction CANNOT
#                                   clear, because evicting pods does not delete replicas.
#            + 20 GiB            <- OS + container images + logs. Near constant,
#                                   hence absolute rather than a share.
#   ...clamped to Longhorn's own 30%, so this can only ever REDUCE. Without the
#   clamp the constant dominates on small disks and a 40 GB VM-tier node would go
#   from 12 GiB reserved to 24 GiB — halving usable storage on the nodes with
#   least to spare.
longhorn_reservation_bytes() { # <disk_bytes> → reserved bytes on stdout
  local max="$1" target ceiling
  case "$max" in ''|*[!0-9]*) printf '0'; return 0 ;; esac
  [ "$max" -gt 0 ] || { printf '0'; return 0; }
  target=$(( max / 10 + 20 * 1024 * 1024 * 1024 ))
  ceiling=$(( max * 30 / 100 ))
  if [ "$target" -gt "$ceiling" ]; then target=$ceiling; fi
  printf '%s' "$target"
}

rightsize_longhorn_disk_reservation() {
  [[ "$SKIP_LONGHORN" == true ]] && return 0
  kctl get crd nodes.longhorn.io >/dev/null 2>&1 || return 0

  # storageMaximum is populated by longhorn-manager once it has inspected the
  # disk, which can lag the Helm --wait. Poll briefly rather than skipping: a
  # miss here is the exact "fresh install keeps the 30% default" failure this
  # function exists to prevent.
  local tries=0 node disks disk max target
  while (( tries < 12 )); do
    local any=0
    for node in $(kctl -n longhorn-system get nodes.longhorn.io -o jsonpath='{.items[*].metadata.name}' 2>/dev/null); do
      disks=$(kctl -n longhorn-system get nodes.longhorn.io "$node" \
                -o go-template='{{range $k, $v := .spec.disks}}{{$k}}{{"\n"}}{{end}}' 2>/dev/null || true)
      for disk in $disks; do
        [[ -n "$disk" ]] || continue
        max=$(kctl -n longhorn-system get nodes.longhorn.io "$node" \
                -o jsonpath="{.status.diskStatus.${disk}.storageMaximum}" 2>/dev/null || echo "")
        case "$max" in ''|*[!0-9]*) continue ;; esac
        [[ "$max" -gt 0 ]] || continue
        any=1
        target="$(longhorn_reservation_bytes "$max")"
        kctl -n longhorn-system patch nodes.longhorn.io "$node" --type=merge \
          -p "{\"spec\":{\"disks\":{\"${disk}\":{\"storageReserved\":${target}}}}}" >/dev/null 2>&1 || true
        log "Longhorn ${node}/${disk}: storageReserved → $(( target / 1024 / 1024 / 1024 ))GiB of $(( max / 1024 / 1024 / 1024 ))GiB disk."
      done
    done
    (( any == 1 )) && return 0
    tries=$(( tries + 1 ))
    sleep 5
  done
  # Non-fatal: the hourly host-config converge runs the same migration and will
  # correct it. Say so, rather than leaving the operator to notice the number.
  warn "Longhorn disk not reporting storageMaximum yet — reservation left at the 30% default; the hourly host-config converge will right-size it."
  return 0
}

# Longhorn's iSCSI disks (vendor IET, product VIRTUAL-DISK) must stay out of
# multipathd. Each Longhorn instance manager numbers its iSCSI targets from 1
# and a disk's WWID is derived from target + LUN, so while a node runs two
# instance managers — every Longhorn upgrade, until each volume has re-attached
# — two disks can share a WWID. multipathd (on by default on Ubuntu) takes them
# for two paths to one device and claims the new disk, which can then be neither
# formatted nor mounted, and it records the WWID, so later disks on that target
# are claimed too. Measured on DEV (Ubuntu 24.04) on the 1.12 -> 1.13 upgrade: a
# new volume's mkfs refused with "apparently in use by the system". This is
# Longhorn's documented prerequisite. The file is written whether or not
# multipath-tools is installed, so installing it later is covered too;
# host-migration 2026.10.17/0006 writes the same file on existing nodes.
LONGHORN_MULTIPATH_CONF="/etc/multipath/conf.d/insula-longhorn.conf"
configure_longhorn_multipath_blacklist() {
  mkdir -p "$(dirname "$LONGHORN_MULTIPATH_CONF")"
  cat > "$LONGHORN_MULTIPATH_CONF" <<'MULTIPATH_CONF'
# Written by Insula (scripts/bootstrap.sh, host-migration 2026.10.17/0006):
# keep Longhorn's iSCSI disks out of multipathd.
blacklist {
    device {
        vendor "IET"
        product "VIRTUAL-DISK"
    }
}
MULTIPATH_CONF
  # A node re-bootstrapped after running Longhorn may still list Longhorn
  # disks' WWIDs (tgt's 360000000000000000e prefix) as multipath devices; drop
  # them, or multipathd keeps claiming those disks regardless.
  local wwids=/etc/multipath/wwids
  if [[ -f "$wwids" ]] && grep -qE '^/360000000000000000e[0-9a-f]+/$' "$wwids"; then
    sed -i -E '/^\/360000000000000000e[0-9a-f]+\/$/d' "$wwids"
  fi
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet multipathd 2>/dev/null; then
    multipathd reconfigure >/dev/null 2>&1 \
      || warn "multipathd reconfigure failed — the Longhorn blacklist applies when multipathd next restarts."
  fi
  log "Longhorn iSCSI disks blacklisted from multipathd (${LONGHORN_MULTIPATH_CONF})."
}

install_longhorn() {
  if [[ "$SKIP_LONGHORN" == true ]]; then
    log "Skipping Longhorn (--skip-longhorn). Using local-path for storage."
    return 0
  fi

  if kctl get deployment -n longhorn-system longhorn-driver-deployer &>/dev/null 2>&1; then
    log "Longhorn already installed, skipping."
    return 0
  fi

  log "Installing Longhorn distributed storage..."

  # Prerequisites should already be installed (open-iscsi, nfs-common)
  systemctl enable --now iscsid 2>/dev/null || true

  # --force-update on every `repo add` for the reason spelled out in
  # install_sealed_secrets: a plain `repo add` will NOT overwrite an existing
  # repo entry's URL, and the refusal is swallowed by `|| true`, so a host
  # carrying a stale entry silently keeps resolving charts from the old URL.
  # NOTE charts.longhorn.io's index resolves downloads to GitHub release assets,
  # so chart pulls here inherit GitHub's availability — that is what helm_cmd's
  # transient retry covers.
  helm_cmd repo add --force-update longhorn https://charts.longhorn.io 2>/dev/null || true
  helm_cmd repo update

  # longhornUI.replicas=1 and csi.*ReplicaCount=1 — the counts platform-api
  # holds these at (system-pod-placement). The chart's defaults (UI 2, each
  # CSI sidecar 3) all start on this server, the only one at install time,
  # and sit there until platform-api's first pass. The dashboard is
  # operator-facing only and on no client request path.
  #
  # guaranteedInstanceManagerCPU=8 (default 12) — each instance-manager
  # *reserves* this % of node CPU regardless of actual usage. At 12%,
  # a 4-CPU server reserves 480m per node (240m on a 2-CPU worker)
  # while real-world steady-state usage on small-tenant hosting is
  # 5-45m. Lowering to 8% reclaims ~480m of schedulable CPU across a
  # 3-server cluster while leaving 6-10× headroom over observed peaks.
  # Deployments with heavy IO (tenants doing high-IOPS DB workloads)
  # should override back to 12 via:
  #   kubectl -n longhorn-system patch setting/guaranteed-instance-manager-cpu \
  #     --type=merge -p '{"value":"12"}'
  #
  # concurrentReplicaRebuildPerNodeLimit=2 (default 5) — caps how many
  # replica rebuilds run in parallel per node. 5 is tuned for clusters
  # with 100+ volumes; for 3-4 server clusters with <50 volumes the
  # extra concurrency just produces CPU spikes during recovery without
  # meaningful rebuild-time benefit.
  # concurrentAutomaticEngineUpgradePerNodeLimit=1 (default 0 = never) — after
  # a Longhorn update, each healthy volume moves to the new engine by itself,
  # one at a time per server. At 0 a volume keeps the engine it was created
  # with, and no engine fix ever reaches it. Existing clusters: host-migration
  # 2026.12.11/0006.
  # csi.kubeletRootDir: Longhorn's auto-discovery spawns a discover-
  # proc-kubelet-cmdline Pod that reads kubelet's /proc/<pid>/cmdline
  # to find --root-dir. On RHEL-family hosts (Rocky 10.1, Alma 9, RHEL
  # 9) SELinux blocks /proc cross-process reads from a Pod, the
  # discover Pod stays Pending, the driver-deployer aborts after 120s
  # with "didn't complete within 120 seconds", and CSI never deploys.
  # Skipping the auto-discovery by passing the path explicitly is safe
  # on every distro because k3s ALWAYS uses /var/lib/kubelet (see
  # install_k3s_server — no --kubelet-arg=root-dir override). Surfaced
  # on Rocky 10.1 fresh install.
  # Longhorn 1.13:
  #   * networkPolicies.restrictInternalTraffic=false — 1.13 turns on ingress
  #     NetworkPolicies for its internal endpoints by default. They admit
  #     longhorn-manager :9500 only from longhorn-system, which cuts off the
  #     VictoriaMetrics scrape (monitoring) and platform-api's longhorn-backend
  #     calls; and k3s with Calico VXLAN + WireGuard is not among the CNI
  #     combinations Longhorn has validated the policies on. Turning it on is
  #     a separate hardening step with additive policies for those callers.
  #   * longhornGlobalManager.tolerations — the new cluster-wide pod/PV
  #     controller Deployment tolerates the server-only taint like the rest of
  #     Longhorn, so it can run on a server that opted out of tenant workloads.
  #   * longhornGlobalManager.replicas=1 — it is leader-elected (one leader,
  #     warm standbys). The chart's three replicas, spread only by preference,
  #     all start on this server and never move when the others join.
  #     platform-api scales it with the other leader-elect operators (two in
  #     HA) and keeps one per server (system-pod-placement).
  local longhorn_chart
  longhorn_chart="$(fetch_pinned_chart longhorn/longhorn "${LONGHORN_VERSION}")" || error "Could not fetch a verified longhorn/longhorn chart ${LONGHORN_VERSION} — see above."
  helm_cmd upgrade --install longhorn "${longhorn_chart}" \
    --namespace longhorn-system \
    --create-namespace \
    --version "${LONGHORN_VERSION}" \
    --set csi.kubeletRootDir=/var/lib/kubelet \
    --set defaultSettings.defaultReplicaCount=1 \
    --set defaultSettings.replicaAutoBalance=best-effort \
    --set defaultSettings.storageMinimalAvailablePercentage=15 \
    --set defaultSettings.defaultDataLocality=best-effort \
    --set defaultSettings.removeSnapshotsDuringFilesystemTrim=true \
    --set defaultSettings.guaranteedInstanceManagerCPU=8 \
    --set defaultSettings.concurrentReplicaRebuildPerNodeLimit=2 \
    --set defaultSettings.concurrentAutomaticEngineUpgradePerNodeLimit=1 \
    --set-string 'defaultSettings.taintToleration=insula.host/server-only=true:NoSchedule' \
    --set longhornUI.replicas=1 \
    --set csi.attacherReplicaCount=1 \
    --set csi.provisionerReplicaCount=1 \
    --set csi.resizerReplicaCount=1 \
    --set csi.snapshotterReplicaCount=1 \
    --set 'longhornManager.resources.requests.cpu=50m' \
    --set 'longhornManager.resources.requests.memory=128Mi' \
    --set 'longhornDriver.resources.requests.cpu=50m' \
    --set 'longhornDriver.resources.requests.memory=128Mi' \
    --set 'longhornUI.resources.requests.cpu=10m' \
    --set 'longhornUI.resources.requests.memory=64Mi' \
    --set networkPolicies.restrictInternalTraffic=false \
    --set longhornGlobalManager.replicas=1 \
    --set 'longhornGlobalManager.tolerations[0].key=insula.host/server-only' \
    --set 'longhornGlobalManager.tolerations[0].operator=Exists' \
    --set 'longhornGlobalManager.tolerations[0].effect=NoSchedule' \
    --wait \
    --timeout 600s

  # Set Longhorn as the default StorageClass, demote local-path
  kctl patch storageclass local-path -p '{"metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"false"}}}' 2>/dev/null || true
  kctl patch storageclass longhorn -p '{"metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"true"}}}' 2>/dev/null || true

  # Right-size the default disk's reservation NOW, at install time.
  #
  # Longhorn reserves 30% of the default disk. That is well judged on the 80 GB
  # reference node (24 GiB) and absurd on a big root disk — 150 GiB on a 512 GB
  # one — because what it protects (OS, container images, logs) is roughly
  # constant while a percentage scales with the disk.
  #
  # host-migration 2026.8.2/0002 already fixes this, and that was the whole
  # problem: it is the ONLY place that fixed it. A migration converges an
  # EXISTING node on the hourly host-config timer; it does nothing for the disk
  # Longhorn creates during a fresh install. So every new cluster came up with
  # the 30% default and stayed there until a converge tick happened to run —
  # and an operator watching their brand-new 512 GB node reported 150 GB gone.
  # Install-time defaults have to be fixed at install time.
  rightsize_longhorn_disk_reservation

  # External CSI snapshotter — installs the snapshot.storage.k8s.io
  # CRDs (VolumeSnapshot, VolumeSnapshotContent, VolumeSnapshotClass)
  # and the snapshot-controller Deployment. Required by:
  #   - The platform-managed VolumeSnapshotClass `longhorn`
  #     (k8s/base/longhorn/csi-snapshots.yaml) that bridges Longhorn
  #     snapshots to Kubernetes snapshot CRs.
  #   - CNPG bootstrap.recovery.volumeSnapshots — the Postgres PITR
  #     auto-promote endpoint depends on this to wrap an existing
  #     Longhorn snapshot for CNPG to recover from.
  # Pinned to v8.7.1 (latest stable). v8 requires k8s >= 1.25 (CRD CEL
  # validation rules) — we run >= 1.35, so this is satisfied. The
  # VolumeSnapshot storage version is v1 (since external-snapshotter
  # v4.1); no v1beta1 objects exist on our clusters, so the CRD bump is
  # purely additive.
  #
  # Two things the tag alone does not give you:
  #   * The controller IMAGE. Upstream's setup-snapshot-controller.yaml at a
  #     tag deploys the PREVIOUS release's image (v8.7.1's still names v8.6.0,
  #     and v8.6.0's named v8.5.0 — what clusters on the v8.6.0 pin ran),
  #     so the image is rewritten to snap_ver below.
  #   * The VolumeGroupSnapshot CRDs. From v8.7.0 the group-snapshot feature
  #     is GA and on: without its CRDs the controller logs list errors for up
  #     to 30s at every start, then a warning, and runs without it. They are
  #     upstream's standard CRD set (client/config/crd/kustomization.yaml);
  #     Longhorn does not create group snapshots, so nothing uses them.
  # Existing clusters: host-migration 2026.11.19/0002.
  log "Installing external-snapshotter CRDs + controller (CNPG PITR + VolumeSnapshotClass dep)…"
  local snap_ver="v8.7.1"
  local snap_base="https://raw.githubusercontent.com/kubernetes-csi/external-snapshotter/${snap_ver}"

  # external-snapshotter v7+ renamed the snapshot-controller pod selector
  # from `app: snapshot-controller` to `app.kubernetes.io/name:
  # snapshot-controller`. spec.selector is IMMUTABLE, so `kubectl apply`
  # over a pre-v7 Deployment fails ("field is immutable"). Delete the old
  # Deployment first so the apply below recreates it with the new selector.
  # Safe: snapshot-controller is a stateless leader-elected control loop —
  # the VolumeSnapshot/Content/Class CRD objects it reconciles persist
  # independently, so a brief gap only delays reconciliation, never data.
  # Idempotent: skipped on a fresh install (no Deployment) and on an
  # already-v7+ cluster (selector already carries app.kubernetes.io/name).
  if kctl get deploy -n kube-system snapshot-controller >/dev/null 2>&1 \
     && [[ -z "$(kctl get deploy -n kube-system snapshot-controller \
          -o jsonpath='{.spec.selector.matchLabels.app\.kubernetes\.io/name}' 2>/dev/null)" ]]; then
    log "Replacing pre-v7 snapshot-controller Deployment (immutable selector changed)…"
    kctl delete deploy -n kube-system snapshot-controller --ignore-not-found
  fi

  for f in \
    "client/config/crd/snapshot.storage.k8s.io_volumesnapshotclasses.yaml" \
    "client/config/crd/snapshot.storage.k8s.io_volumesnapshotcontents.yaml" \
    "client/config/crd/snapshot.storage.k8s.io_volumesnapshots.yaml" \
    "client/config/crd/groupsnapshot.storage.k8s.io_volumegroupsnapshotclasses.yaml" \
    "client/config/crd/groupsnapshot.storage.k8s.io_volumegroupsnapshotcontents.yaml" \
    "client/config/crd/groupsnapshot.storage.k8s.io_volumegroupsnapshots.yaml" \
    "deploy/kubernetes/snapshot-controller/rbac-snapshot-controller.yaml" \
    "deploy/kubernetes/snapshot-controller/setup-snapshot-controller.yaml"; do
    # Same masked-failure story as tigera-operator above: this used to apply
    # straight from the URL with `|| true`, so a 429 left the VolumeSnapshot
    # CRDs absent and the failure only surfaced later as "no matches for kind
    # VolumeSnapshotClass" while applying the platform overlay.
    local _snap_cache="/var/lib/insula/cache/external-snapshotter-${snap_ver}-$(basename "$f")"
    if fetch_manifest_cached "${snap_base}/${f}" "$_snap_cache"; then
      # The controller image named by the tag lags one release (see above).
      sed -i -E "s#(registry\.k8s\.io/sig-storage/snapshot-controller:)v[0-9.]+#\1${snap_ver}#" "$_snap_cache"
      kctl apply -f "$_snap_cache" 2>&1 | grep -v "unchanged" || true
    else
      warn "  skipping ${f##*/} — VolumeSnapshot CRDs will be missing and Longhorn's VolumeSnapshotClass apply will fail"
    fi
  done

  marker_set "longhorn-installed"
  log "Longhorn installed (replicas=1, auto-balance=best-effort). Add nodes to increase replicas."
}

# M10: CloudNative-PG (CNPG) operator — passive install.
#
# The operator watches for `Cluster` CRs and orchestrates
# active-passive Postgres replication. We install the operator
# unconditionally on server nodes (unless --skip-cnpg) so flipping
# the Postgres topology to replicated in the future is a single-CR
# apply — no operator migration needed when the cluster crosses
# the 3-server HA threshold (M8).
#
# No Cluster CR is applied here; the existing platform Postgres
# StatefulSet keeps running unchanged. Activation is a manual
# operator step with pre-reqs (existing-PVC import, failover plan,
# monitoring review).
#
# Installed in its own namespace (cnpg-system) so a later
# `helm uninstall` reverts cleanly without touching other platform
# state.
install_cnpg() {
  if [[ "$SKIP_CNPG" == true ]]; then
    log "Skipping CloudNative-PG operator (--skip-cnpg)."
    return 0
  fi

  helm_cmd repo add --force-update cnpg https://cloudnative-pg.github.io/charts 2>/dev/null || true
  helm_cmd repo update

  # Detect the currently-installed chart version. helm list -o json
  # emits a single-line JSON array (no pretty-print); each element has
  # `name`, `chart` ("cloudnative-pg-<ver>"), and `status`. We capture
  # once (avoid TOCTOU between the existence check and the version
  # extraction) and only treat a `deployed` release as "already at
  # target" — a stuck `failed` / `pending-upgrade` release at the
  # right version still needs to be re-run to recover.
  #
  # WHY upgrade-aware: bumping CNPG_CHART_VERSION alone wasn't
  # picked up by re-running bootstrap; the previous skip-if-deployment
  # -exists short-circuit prevented the upgrade. A bump now triggers
  # a controlled operator roll; the new operator then updates the
  # instance manager inside each running Postgres pod (in-place
  # updates, below) and restarts no instance unless it also changes
  # the instance pod spec.
  local helm_json
  helm_json=$(helm_cmd list -n cnpg-system -o json 2>/dev/null || echo "[]")
  local current_chart_ver=""
  local current_status=""
  if printf '%s' "$helm_json" | grep -q '"name":"cnpg"'; then
    current_chart_ver=$(printf '%s' "$helm_json" \
      | sed -n 's/.*"name":"cnpg".*"chart":"cloudnative-pg-\([^"]*\)".*/\1/p' \
      | head -n1)
    current_status=$(printf '%s' "$helm_json" \
      | sed -n 's/.*"name":"cnpg".*"status":"\([^"]*\)".*/\1/p' \
      | head -n1)
  fi

  if [[ -n "$current_chart_ver" \
        && "$current_chart_ver" == "$CNPG_CHART_VERSION" \
        && "$current_status" == "deployed" ]]; then
    log "CloudNative-PG operator already at chart ${CNPG_CHART_VERSION} (deployed), skipping."
    return 0
  fi

  if [[ -n "$current_chart_ver" ]]; then
    log "Upgrading CloudNative-PG operator: chart ${current_chart_ver} (${current_status:-unknown}) → ${CNPG_CHART_VERSION}."
    log "  Existing Cluster CRs get the new instance manager in place; Postgres keeps running unless the instance pod spec changes."
  else
    log "Installing CloudNative-PG operator (passive — no Cluster CR applied)..."
  fi

  # maxConcurrentReconciles=3 (default 10): we never run more than
  # ~5 Cluster CRs (system-db + future per-tenant); 3 workers is
  # plenty and saves ~50 Mi resident in the operator pod.
  # ENABLE_INSTANCE_MANAGER_INPLACE_UPDATES: an operator update swaps the
  # instance manager inside the running Postgres pods instead of
  # restarting every instance (existing clusters: host-migration
  # 2026.11.16/0001). --set-string because ConfigMap data must be a
  # string: --set renders an unquoted bool, and the API server refuses
  # to create the ConfigMap.
  # See cnpg/cloudnative-pg chart values.yaml for full list.
  local cnpg_chart
  cnpg_chart="$(fetch_pinned_chart cnpg/cloudnative-pg "${CNPG_CHART_VERSION}")" || error "Could not fetch a verified cnpg/cloudnative-pg chart ${CNPG_CHART_VERSION} — see above."
  helm_cmd upgrade --install cnpg "${cnpg_chart}" \
    --namespace cnpg-system \
    --create-namespace \
    --version "${CNPG_CHART_VERSION}" \
    --set monitoring.podMonitorEnabled=false \
    --set maxConcurrentReconciles=3 \
    --set-string config.data.ENABLE_INSTANCE_MANAGER_INPLACE_UPDATES=true \
    --wait \
    --timeout 600s

  log "CloudNative-PG operator at chart ${CNPG_CHART_VERSION}."
}

# install_monitoring removed (ADR-051). The metrics stack
# is now Flux-managed: k8s/base/monitoring/ ships a single VictoriaMetrics
# vmsingle pod (scrape + TSDB + query + VMUI, ~128Mi) included by the
# development/production overlays — no helm step, nothing to do here.
# The previous kube-prometheus-stack + Loki helm path (~1.5-2.5Gi, not
# GitOps-managed) is gone; see docs/operations/MONITORING_OBSERVABILITY.md
# (incl. the uninstall note for clusters that ever ran --with-monitoring).

# The release tag a production install pins: --release-tag, else v<platform/VERSION>
# of the checkout running bootstrap (the version whose scripts do the install).
# Unvalidated — install_flux enforces the CalVer shape and that the tag exists.
resolve_production_release_tag() {
  local tag="$RELEASE_TAG"
  if [[ -z "$tag" && -r "${BOOTSTRAP_SCRIPT_DIR}/../platform/VERSION" ]]; then
    tag="v$(tr -d '[:space:]' < "${BOOTSTRAP_SCRIPT_DIR}/../platform/VERSION")"
  fi
  printf '%s' "$tag"
}

# The git ref apply_platform_manifests clones for its one-shot apply (the
# "seed"): the SAME ref Flux reconciles. Seeding from origin HEAD (main) while
# Flux was pinned to a release tag applied main's manifests on a `--release-tag
# v2026.10.2` install with an RC on main — RC images ran the RC's DB migrations
# before Flux rolled them back, and main-only objects (admission policies) were
# left behind for good, since Flux prunes only what it applied itself.
#
# Order: the live GitRepository's pinned tag/branch (a RE-run on a cluster the
# upgrade flow has since re-pinned must not seed an older release); else the tag
# Flux resolved from a semver range (staging — waits for the first artifact);
# else, with no source at all (--skip-flux), the ref install_flux would pin.
# Prints nothing and returns 1 when it cannot know (staging without a source).
platform_seed_ref() {
  local src
  case "$PLATFORM_ENV" in
    dev)        src="hosting-platform" ;;
    staging)    src="hosting-platform-staging" ;;
    production) src="hosting-platform-production" ;;
    *)          return 1 ;;
  esac
  if [[ "$SKIP_FLUX" != true ]]; then
    local pinned rev _
    pinned="$(kctl -n flux-system get gitrepository "$src" -o jsonpath='{.spec.ref.tag}' 2>/dev/null)"
    [[ -z "$pinned" ]] && pinned="$(kctl -n flux-system get gitrepository "$src" -o jsonpath='{.spec.ref.branch}' 2>/dev/null)"
    if [[ -n "$pinned" ]]; then printf '%s' "$pinned"; return 0; fi
    # Only staging's semver source has no pinned ref — wait for the tag Flux
    # resolved. Revision shape: "<tag>@sha1:<sha>"; a semver source only ever
    # resolves to a tag, anything else (a branch name) is not what staging promises.
    if [[ "$PLATFORM_ENV" == "staging" ]]; then
      for _ in $(seq 1 "${SEED_REF_WAIT_TRIES:-24}"); do
        rev="$(kctl -n flux-system get gitrepository "$src" -o jsonpath='{.status.artifact.revision}' 2>/dev/null)"
        if [[ "$rev" =~ ^(v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?)@sha1: ]]; then
          printf '%s' "${BASH_REMATCH[1]}"; return 0
        fi
        sleep 5
      done
    fi
  fi
  case "$PLATFORM_ENV" in
    dev)        printf 'development' ;;
    production) resolve_production_release_tag ;;
    *)          return 1 ;;
  esac
}

install_flux() {
  if [[ "$SKIP_FLUX" == true ]]; then
    log "Skipping Flux v2 (--skip-flux)."
    return 0
  fi

  if kctl get deployment -n flux-system source-controller &>/dev/null 2>&1; then
    log "Flux already installed, skipping."
    return 0
  fi

  log "Installing Flux v2..."
  # dropped --components-extra=image-reflector-controller,
  # image-automation-controller. Replaced by the in-CI tag-pin step in
  # .github/workflows/build-deploy.yml which uses the workflow's
  # ephemeral GITHUB_TOKEN to commit newTag bumps directly. Saves
  # ~333 Mi RAM per cluster and removes the PAT-rotation failure mode
  # that took out staging image promotion →.
  flux install --kubeconfig="$KUBECONFIG" --timeout=300s

  # Determine which git ref Flux should watch (ADR-053).
  #   dev        → branch `development` — the UPSTREAM integration branch; the
  #                DEV cluster auto-deploys every push to it (bleeding-edge).
  #   staging    → a SEMVER TAG RANGE (`>=0.0.0-0`, RC + stable) — the
  #                release-validation cluster auto-follows the newest tag every
  #                manual `cut-release.sh [--prerelease]` produces.
  #   production → a PINNED RELEASE TAG, never a branch (ADR-045 Decision 10:
  #                production pulls signed releases — the W11 version-poller
  #                surfaces newer ones and the W13 upgrade flow re-pins
  #                spec.ref.tag on operator approval).
  local flux_branch=""
  local flux_tag=""
  local flux_semver=""
  if [[ "$PLATFORM_ENV" == "dev" ]]; then
    flux_branch="development"
  elif [[ "$PLATFORM_ENV" == "staging" ]]; then
    flux_semver=">=0.0.0-0"   # newest RC or stable; Masterminds semver needs the -0 to include prereleases
  elif [[ "$PLATFORM_ENV" == "production" ]]; then
    # Tag precedence: --release-tag override, else v<platform/VERSION>
    # of THIS checkout (Decision: first prod bootstrap lands on the
    # version whose scripts are doing the bootstrapping — no skew
    # between the bootstrap logic and the manifests it applies).
    flux_tag="$(resolve_production_release_tag)"
    if [[ ! "$flux_tag" =~ ^v[0-9]{4}\.[0-9]{1,2}\.[0-9]+$ ]]; then
      error "Production Flux source needs a CalVer release tag (got '${flux_tag:-<empty>}').
Pass --release-tag vYYYY.M.PATCH or bootstrap from a release-tag checkout
(git checkout vYYYY.M.PATCH) so platform/VERSION matches a published release."
    fi
    # Fail fast if the tag isn't on the remote — a typo'd tag would
    # otherwise leave Flux Ready=False on a fresh production install.
    if ! git ls-remote --tags "$REPO_URL" "refs/tags/${flux_tag}" 2>/dev/null | grep -q .; then
      error "Release tag ${flux_tag} not found on ${REPO_URL}.
Cut it first (scripts/cut-release.sh) or pass an existing tag via --release-tag."
    fi
  fi

  # Source name must match the declarative GitRepository YAML names.
  # Role-derived — intentionally NOT renamed with the branch. (The W13
  # upgrade flow is name-agnostic: it resolves the source via the
  # platform Kustomization's sourceRef.)
  local source_name="hosting-platform"
  if [[ "$PLATFORM_ENV" == "staging" ]]; then
    source_name="hosting-platform-staging"
  elif [[ "$PLATFORM_ENV" == "production" ]]; then
    source_name="hosting-platform-production"
  fi

  # Overlay directory (ADR-053):
  #   dev        → k8s/overlays/development (full config; build-deploy pins it
  #                on the development branch)
  #   staging    → k8s/overlays/staging (bases on production; inherits the
  #                cut-release-stamped pins — tests exactly what prod will pull)
  #   production → k8s/overlays/production
  local overlay_dir="$PLATFORM_ENV"
  if [[ "$PLATFORM_ENV" == "dev" ]]; then
    overlay_dir="development"
  fi

  if [[ -n "$flux_tag" ]]; then
    log "Configuring Flux source and kustomization for ${PLATFORM_ENV} (tag=${flux_tag}, source=${source_name})..."
    flux create source git "$source_name" \
      --url="$REPO_URL" \
      --tag="$flux_tag" \
      --interval=1m \
      --kubeconfig="$KUBECONFIG"
  elif [[ -n "$flux_semver" ]]; then
    # Staging (ADR-053): track the highest tag matching the range — so each
    # manual RC/stable cut rolls automatically (stable supersedes its own RCs).
    log "Configuring Flux source and kustomization for ${PLATFORM_ENV} (tag-semver=${flux_semver}, source=${source_name})..."
    flux create source git "$source_name" \
      --url="$REPO_URL" \
      --tag-semver="$flux_semver" \
      --interval=1m \
      --kubeconfig="$KUBECONFIG"
  else
    log "Configuring Flux source and kustomization for ${PLATFORM_ENV} (branch=${flux_branch}, source=${source_name})..."
    flux create source git "$source_name" \
      --url="$REPO_URL" \
      --branch="$flux_branch" \
      --interval=1m \
      --kubeconfig="$KUBECONFIG"
  fi

  # Apply via YAML so we can include spec.patches: strip
  # spec.instances from the CNPG Cluster manifest before Flux SSA-
  # applies it. Otherwise Flux owns the field and reverts the
  # platform-storage-policy reconciler's imperative HA scale within
  # ~30s. CNPG operator defaults instances=1 when absent — the
  # right floor for fresh clusters. Apply HA flips to 3 imperatively.
  #
  # The delimiter is UNQUOTED on purpose (${overlay_dir} / ${source_name} must
  # expand), which means the body is also subject to command substitution.
  # Keep BACKTICKS and $( ) out of it — including inside YAML '#' comments.
  # Prose backticks in the comments below used to run as commands during every
  # install, printing "op:: command not found", "kustomize: command not found"
  # etc. to the operator's console. Use 'single quotes'
  # for inline code in this block; \${DOMAIN} is escaped for the same reason.
  # Guard: scripts/ci-heredoc-expansion-check.sh.
  cat <<KUSTYAML | kctl apply -f -
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: platform
  namespace: flux-system
spec:
  # 5m is the DRIFT-CORRECTION cadence, not the deploy latency. kustomize-
  # controller watches its GitRepository source and reconciles immediately on a
  # new artifact revision, so a push still lands in seconds — this interval only
  # sets how often an UNCHANGED revision is re-applied to undo manual drift.
  #
  # It was 1m, which on the production cluster meant re-applying all 272
  # inventory objects every 60s at 4.8-9.4s of CPU per pass: a sustained 4.32
  # server-side-applies per second, ~12% of ALL apiserver traffic, and the
  # single largest contributor to k3s's CPU after the apiserver's own work.
  # Nothing needed that cadence — this repo's overlays change on release, not
  # continuously. 5m matches what k8s/base/flux/kustomization-*.yaml already
  # declared (those manifests describe a differently-named object and are never
  # applied; bootstrap's copy here is the one every cluster actually runs).
  #
  # Existing clusters are NOT reached by this — the object is created once, by
  # hand, at bootstrap. platform/host-migrations/<ver>/*-flux-kustomization-interval.sh
  # patches them in place.
  interval: 5m
  path: ./k8s/overlays/${overlay_dir}
  prune: true
  sourceRef:
    kind: GitRepository
    name: ${source_name}
  # All overlays templatize the cluster apex as \${DOMAIN}; Flux
  # substitutes from the platform-cluster-config ConfigMap (created
  # earlier by generate_platform_secrets/runtime-config). Without
  # this, longhorn-ui / admin / stalwart Ingress renders with the
  # literal "longhorn.\${DOMAIN}" host and the whole Kustomization
  # blocks on dry-run. See feedback_no_code_reverts: this is the
  # piece bootstrap.sh was missing on testing.
  postBuild:
    substituteFrom:
      - kind: ConfigMap
        name: platform-cluster-config
        optional: false
  patches:
    # NOTE: the former 'op: remove /spec/instances' patch on the
    # system-db Cluster was DELETED. k8s/base/database.yaml intentionally OMITS
    # spec.instances (CNPG defaults 1; Apply HA patches it imperatively and the
    # 'ssa: merge' annotation already keeps Flux off fields absent from the
    # manifest), so the patch was redundant — AND a JSON6902 'op: remove' on a
    # field that isn't there FAILS the whole 'kustomize build', which silently
    # broke Flux reconcile on every fresh cluster ("error in remove for path:
    # '/spec/instances': Unable to remove nonexistent key"). The patch became
    # fatal when its target was corrected from the stale
    # 'postgres' name to 'system-db' (which exists, but has no instances field).
    # strip spec.schedule from Flux's view of the
    # stalwart-snapshot CronJob so Flux never tries to apply it. The
    # field is operator-owned via the /backups/mail?tab=routing UI which
    # calls applyMailSnapshotRetention → applyPatch(force:true) with the
    # fieldManager 'platform-api.snapshot-settings'. Pre-fix Flux's
    # IgnoreConflicts/Merge annotations did NOT actually preserve field
    # ownership across reconciles (live E2E confirmed Flux always took
    # over and reverted the operator's value). The CronJob already
    # exists in-cluster with a valid schedule, so removing it from
    # Flux's apply input leaves the live value untouched.
    - patch: |
        # Strip ONLY /spec/suspend — it is owned by the platform-api
        # mail-snapshot reconciler (suspended until a mail backup target
        # is bound); stripping it stops Flux re-suspending an
        # operator-enabled job. suspend is optional (defaults false), so
        # removing it never trips required-field validation.
        #
        # We deliberately do NOT strip /spec/schedule: removing a REQUIRED
        # field makes Flux apply a schedule-less CronJob, which fails the
        # apiserver dry-run ("spec.schedule: Required value") and pins the
        # platform Kustomization at Ready=False on fresh bootstrap (the
        # field has no surviving owner at apply time). Instead the manifest
        # ships a valid default (*/30); the reconciler SSA-asserts the
        # operator override (system_settings.mail_snapshot_schedule) every
        # 5 min and the CronJob's kustomize.toolkit.fluxcd.io/ssa:
        # IgnoreConflicts annotation keeps Flux from reverting it.
        - op: remove
          path: /spec/suspend
      target:
        group: batch
        version: v1
        kind: CronJob
        name: stalwart-snapshot
    # same strip for the shim-bridged DR CronJobs —
    # their /spec/suspend is owned by platform-api's dr-cronjobs bridge
    # (unsuspended when the SYSTEM class is bound). Without the strip,
    # Flux re-suspends them on every sync and the bridge fights it
    # forever (caught live on the DEV cluster: reconciler logged
    # "unsuspended" while the CronJobs stayed suspended). suspend is
    # optional (defaults false); a fresh cluster creates them
    # unsuspended and the bridge's boot tick suspends them within
    # minutes when no SYSTEM target is bound — hours before their
    # nightly schedules could fire. Existing clusters get this patch
    # via host-migration 2026.8.18/0001.
    # platform-backup-audit dropped from this list with the
    # CronJob itself. Host-migration 2026.9.5/0001 removes the orphaned
    # patch entry from already-bootstrapped clusters; 2026.8.18/0001 was
    # edited in place to stop re-adding it (it is a converger, re-run on
    # every enforce pass, so superseding it would not have been enough).
    - patch: |
        - op: remove
          path: /spec/suspend
      target:
        group: batch
        version: v1
        kind: CronJob
        name: platform-secrets-backup
    - patch: |
        - op: remove
          path: /spec/suspend
      target:
        group: batch
        version: v1
        kind: CronJob
        name: platform-cluster-state-backup
KUSTYAML

  if [[ -n "$flux_tag" ]]; then
    log "Flux v2 installed and configured for ${PLATFORM_ENV} (tag=${flux_tag})."
  elif [[ -n "$flux_semver" ]]; then
    log "Flux v2 installed and configured for ${PLATFORM_ENV} (tag-semver=${flux_semver})."
  else
    log "Flux v2 installed and configured for ${PLATFORM_ENV} (branch=${flux_branch})."
  fi
}

# Tier-1 secrets-bundle import path. Runs BEFORE generate_platform_secrets
# on first install when the operator passes --secrets-bundle + --age-key.
# The bundle is age-encrypted; we decrypt + tar -x to /dev/shm, then
# kubectl apply each Secret manifest. generate_platform_secrets sees the
# pre-existing Secrets and skips re-generation.
#
# Inputs:
#   $SECRETS_BUNDLE_PATH — local path OR http(s) URL
#   $SECRETS_BUNDLE_KEY  — local path to operator-private.key
#
# No-op when SECRETS_BUNDLE_PATH is empty.
#
# Failure modes (each is fatal — better to halt than to half-import):
#   - bundle download fails (URL case)
#   - age binary missing
#   - age decrypt fails (wrong key, corrupt bundle)
#   - tar extraction fails
#   - any individual `kubectl apply` returns non-zero
import_secrets_bundle() {
  if [[ -z "$SECRETS_BUNDLE_PATH" ]]; then
    return 0
  fi
  if [[ -z "$SECRETS_BUNDLE_KEY" ]]; then
    error "--secrets-bundle requires --age-key (path to operator-private.key)"
  fi
  if ! command -v age >/dev/null 2>&1; then
    error "age binary not found — required for --secrets-bundle. Run install_packages."
  fi
  if [[ ! -r "$SECRETS_BUNDLE_KEY" ]]; then
    error "Cannot read --age-key file: $SECRETS_BUNDLE_KEY"
  fi

  log "Importing Tier-1 secrets bundle from: $SECRETS_BUNDLE_PATH"

  local bundle_local
  if [[ "$SECRETS_BUNDLE_PATH" =~ ^https?:// ]]; then
    bundle_local=$(mktemp --tmpdir=/dev/shm bundle.XXXXXX.tar.age 2>/dev/null \
      || mktemp -t bundle.XXXXXX.tar.age)
    if ! curl --retry 3 --retry-delay 2 --retry-connrefused -sSf -L --max-time 120 -o "$bundle_local" "$SECRETS_BUNDLE_PATH"; then
      rm -f "$bundle_local"
      error "Failed to download secrets bundle from $SECRETS_BUNDLE_PATH"
    fi
  else
    if [[ ! -r "$SECRETS_BUNDLE_PATH" ]]; then
      error "Cannot read --secrets-bundle file: $SECRETS_BUNDLE_PATH"
    fi
    bundle_local="$SECRETS_BUNDLE_PATH"
  fi

  # Stage decrypted contents to /dev/shm so plaintext Secret YAML never
  # hits the root filesystem. Trap-based wipe on RETURN/EXIT.
  local stage
  stage=$(mktemp -d --tmpdir=/dev/shm bundle-import.XXXXXX 2>/dev/null \
    || mktemp -d)
  chmod 700 "$stage"
  _bundle_import_cleanup() {
    local s="${stage:-}"
    if [[ -n "$s" && -d "$s" ]]; then
      find "$s" -type f -exec sh -c ': > "$1"' _ {} \; 2>/dev/null || true
      rm -rf "$s"
      stage=""
    fi
    # Only wipe the curl-downloaded copy, NEVER an operator-supplied file.
    if [[ "$SECRETS_BUNDLE_PATH" =~ ^https?:// && -n "${bundle_local:-}" && -f "$bundle_local" ]]; then
      : > "$bundle_local"
      rm -f "$bundle_local"
    fi
  }
  trap _bundle_import_cleanup RETURN EXIT

  # Delegate to the shared profile-aware applier. Same helper used
  # by `make secrets-restore` so both surfaces honour identical
  # semantics. Defence-in-depth: the helper sha256-verifies each
  # YAML against MANIFEST.json before kubectl apply.
  local apply_lib
  apply_lib="$(cd "$(dirname "$0")" && pwd)/lib/apply-secrets-bundle.sh"
  if [[ ! -r "$apply_lib" ]]; then
    error "apply-secrets-bundle.sh helper missing at ${apply_lib}"
  fi
  # shellcheck source=lib/apply-secrets-bundle.sh
  source "$apply_lib"

  log "Importing secrets bundle (profile=${RESTORE_PROFILE})"
  export RESTORE_PROFILE RESTORE_DRY_RUN RESTORE_EXTRACT_TO RESTORE_OVERRIDE_SKIP_AT_RESTORE
  export KCTL=kctl
  if ! apply_secrets_bundle "$bundle_local" "$SECRETS_BUNDLE_KEY"; then
    error "apply-secrets-bundle failed (see [restore] log lines above)"
  fi

  # Trap fires on RETURN to wipe staging dir + curl-downloaded copy.
  marker_set "secrets-bundle-imported"
}

generate_platform_secrets() {
  log "Generating platform secrets..."

  # Ensure the `platform` namespace exists BEFORE we try to write Secrets
  # into it. `apply_platform_manifests` creates it via k8s/base/namespaces.yaml
  # later in the flow — but the Secret writes below run first, so without
  # this, fresh-VM bootstraps fail with "namespaces 'platform' not found".
  # Idempotent: kubectl create --dry-run=client applies are no-ops on
  # pre-existing namespaces.
  kctl create namespace platform --dry-run=client -o yaml | kctl apply -f -

  # Only create secrets if they don't already exist
  if kctl get secret -n platform platform-db-credentials &>/dev/null 2>&1; then
    log "DB credentials secret already exists, skipping."
  else
    local db_password
    db_password="$(openssl rand -base64 24 | tr -d '/+=' | head -c 32)"

    # CNPG initdb requires username + password keys; backend reads url.
    # All three are populated here so the same Secret serves both the
    # CNPG Cluster bootstrap and the platform-api DATABASE_URL.
    kctl create secret generic platform-db-credentials \
      --namespace=platform \
      --from-literal=username="platform" \
      --from-literal=password="$db_password" \
      --from-literal=url="postgresql://platform:${db_password}@postgres.platform.svc.cluster.local:5432/platform"
    log "DB credentials secret created (username + password + url)."
  fi

  if kctl get secret -n platform platform-jwt-secret &>/dev/null 2>&1; then
    log "JWT secret already exists, skipping."
  else
    local jwt_secret
    jwt_secret="$(openssl rand -base64 48 | tr -d '/+=' | head -c 64)"

    kctl create secret generic platform-jwt-secret \
      --namespace=platform \
      --from-literal=secret="$jwt_secret"
    log "JWT secret created."
  fi

  if kctl get secret -n platform platform-secrets &>/dev/null 2>&1; then
    log "Platform secrets already exist, skipping."
  else
    local oidc_key
    oidc_key="$(openssl rand -hex 32)"
    local internal_secret
    internal_secret="$(openssl rand -base64 48 | tr -d '/+=' | head -c 64)"

    kctl create secret generic platform-secrets \
      --namespace=platform \
      --from-literal=platform-encryption-key="$oidc_key" \
      --from-literal=internal-secret="$internal_secret"
    log "Platform secrets created."
  fi

  # backup-target-key — the SINGLE root of all backup encryption.
  # See ADR-043 §13b.
  #
  # 32 cryptographically-random bytes, base64-encoded for storage. Used by:
  #   - rclone `crypt` backends in the backup-rclone-shim DaemonSet
  #   - restic RESTIC_PASSWORD for every restic CronJob
  #   - shim's local S3 access/secret (HKDF-derived in platform-api)
  #
  # The Secret lives in the `platform` namespace, which is in the Tier-1
  # bundle list (backend/src/modules/system-backup/secrets-tiers.ts) — so
  # `make secrets-fetch` automatically captures it offline. Without the
  # offline copy, all upstream backups are permanently unrecoverable
  # after a cluster-loss event.
  #
  # NEVER regenerate this key in-place without explicit operator intent.
  # Rotation is `make backup-target-key-rotate` and requires a 3-step
  # confirmation gate; it INVALIDATES every existing remote backup.
  # kubectl exit code is checked specifically for "not found" — any other
  # error (RBAC, network) propagates a non-zero exit, falls through to the
  # create branch, and `kctl create` then fails-loud because the Secret
  # already exists. That's intentional: silently skipping under transient
  # API errors would leave the cluster without this key.
  if kctl get secret -n platform backup-target-key >/dev/null 2>&1; then
    log "backup-target-key already exists, preserving (rotation requires explicit operator action)."
  else
    # 32 bytes = 256 bits of CSPRNG entropy. Stored base64-encoded.
    # Consumers (rclone crypt, restic, HKDF for shim S3 creds) decode
    # before use. Fingerprint is sha256 of the DECODED raw bytes — the
    # rotation script and platform-api reconciler agree on this
    # convention so cross-checks stay consistent. See RFC §13b.
    local backup_target_key fingerprint
    backup_target_key="$(openssl rand -base64 32 | tr -d '\n')"
    fingerprint="$(printf '%s' "$backup_target_key" | base64 -d | sha256sum | cut -d' ' -f1 | head -c 16)"

    kctl create secret generic backup-target-key \
      --namespace=platform \
      --from-literal=key="$backup_target_key" \
      --from-literal=generated_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      --from-literal=fingerprint="$fingerprint"

    kctl annotate secret -n platform backup-target-key \
      'insula.host/role=backup-target-key' \
      'insula.host/restore-tier=tier-1-platform' \
      --overwrite >/dev/null 2>&1 || true

    log "backup-target-key created (fingerprint: ${fingerprint}…). MUST be backed up offline via 'make secrets-fetch'."
  fi

  # OAuth2 Proxy config secret. Generation is split: the random secrets
  # (client_secret, cookie_secret) are computed ONCE on first creation
  # and preserved across re-runs to avoid invalidating active sessions /
  # the corresponding Dex client. The URL fields, by contrast, are
  # ALWAYS recomputed from the current PLATFORM_DOMAIN — earlier
  # versions of this code skipped the whole secret if it existed,
  # leaving stale env-prefixed hostnames in place when an operator
  # re-bootstrapped after a domain change. Caught on the
  # testing cluster (oauth2-proxy crashlooped because the secret
  # still pointed at dex.staging.testing.example.test).
  local oidc_client_secret="" cookie_secret=""
  if kctl get secret -n platform oauth2-proxy-config &>/dev/null 2>&1; then
    oidc_client_secret=$(kctl get secret -n platform oauth2-proxy-config -o jsonpath='{.data.OAUTH2_PROXY_CLIENT_SECRET}' 2>/dev/null | base64 -d 2>/dev/null || true)
    cookie_secret=$(kctl get secret -n platform oauth2-proxy-config -o jsonpath='{.data.OAUTH2_PROXY_COOKIE_SECRET}' 2>/dev/null | base64 -d 2>/dev/null || true)
  fi
  # Guard against an existing secret with missing / blank fields (older
  # bootstrap layout, partial apply, key rename). Empty values would
  # otherwise pass through as `--from-literal=KEY=` and oauth2-proxy
  # would boot with a blank client_secret — Dex would reject every
  # auth attempt with no obvious upstream error.
  if [[ -z "$oidc_client_secret" ]]; then
    oidc_client_secret="$(openssl rand -base64 32 | tr -d '/+=' | head -c 32)"
    log "OAuth2 Proxy: minted fresh client_secret (no usable value in existing secret)."
  fi
  if [[ -z "$cookie_secret" ]]; then
    cookie_secret="$(openssl rand -base64 32 | tr -d '/+=' | head -c 32)"
    log "OAuth2 Proxy: minted fresh cookie_secret (no usable value in existing secret)."
  fi

  # Hostnames are bare-apex across all environments (no env prefix).
  # See apply_platform_manifests for the matching design choice.
  # redirect_url is deliberately left EMPTY for every environment.
  #
  # oauth2-proxy accepts exactly one --redirect-url. Pinning it to the admin
  # host(what this did until) meant a visitor to the TENANT panel
  # was sent to the IdP with `redirect_uri=https://admin.<apex>/oauth2/callback`
  # and came back on the admin host holding a cookie for a host they were never
  # trying to reach — so `protectTenantViaProxy` could not work at all.
  #
  # Empty, oauth2-proxy derives the callback per request from X-Forwarded-Host
  # (verified against v7.15.3 on a live cluster: the tenant host yields the
  # tenant callback, the admin host the admin one). Both callbacks must be
  # registered on the IdP client — see the dex overlays.
  local issuer_url redirect_url=""
  if [[ "$PLATFORM_ENV" == "dev" ]]; then
    # HTTPS to match Dex's advertised issuer (development/dex/config.yaml:
    # issuer: https://dex.<domain>/dex) + the registered oauth2-proxy client
    # redirectURI. Dex's IngressRoute is websecure-only, so an http issuer
    # 404s and wedges the oauth2-proxy init. The DEV overlay's
    # oauth2-proxy-patch.yaml does token-redeem + JWKS over the cluster-
    # internal Dex Service (plaintext :5556) so this https issuer never needs
    # a publicly-trusted cert; --cookie-secure=true assumes https.
    issuer_url="https://dex.${PLATFORM_DOMAIN}/dex"
  elif [[ "$PLATFORM_ENV" == "staging" ]]; then
    issuer_url="https://dex.${PLATFORM_DOMAIN}/dex"
  else
    # Production: operator may configure an external OIDC issuer
    # (e.g. Auth0, Keycloak). Default to the in-cluster Dex if the
    # operator didn't pin one via OIDC_ISSUER_URL env.
    issuer_url="${OIDC_ISSUER_URL:-https://dex.${PLATFORM_DOMAIN}/dex}"
  fi

  kctl create secret generic oauth2-proxy-config \
    --namespace=platform \
    --from-literal=OIDC_ISSUER_URL="$issuer_url" \
    --from-literal=OAUTH2_PROXY_CLIENT_ID="hosting-platform-oauth2-proxy" \
    --from-literal=OAUTH2_PROXY_CLIENT_SECRET="$oidc_client_secret" \
    --from-literal=OAUTH2_PROXY_COOKIE_SECRET="$cookie_secret" \
    --from-literal=OAUTH2_PROXY_REDIRECT_URL="$redirect_url" \
    --dry-run=client -o yaml | kctl apply -f -
  log "OAuth2 Proxy config secret applied (env=${PLATFORM_ENV}, issuer=${issuer_url})."

  # sftp-gateway needs an ed25519 host key mounted as `sftp-host-keys`
  # in the platform-system namespace. Only the local DinD stack generated
  # this historically; add it here so real-server bootstraps don't leave
  # sftp-gateway stuck in ContainerCreating waiting for the secret.
  kctl create namespace platform-system 2>/dev/null || true
  if kctl get secret -n platform-system sftp-host-keys &>/dev/null 2>&1; then
    log "SFTP host keys secret already exists, skipping."
  else
    local sftp_tmp
    sftp_tmp="$(mktemp -d)"
    ssh-keygen -t ed25519 -N "" -f "${sftp_tmp}/ssh_host_ed25519_key" -q
    kctl create secret generic sftp-host-keys \
      --namespace=platform-system \
      --from-file=ssh_host_ed25519_key="${sftp_tmp}/ssh_host_ed25519_key"
    rm -rf "$sftp_tmp"
    log "SFTP host keys secret created."
  fi

  # sftp-gateway also references platform-secrets (for PLATFORM_ENCRYPTION_KEY
  # used to decrypt mailbox credentials, and internal-secret for its auth
  # callback to platform-api). Mirror the secret to platform-system so the
  # sftp-gateway Deployment can mount it there without cross-namespace secret
  # references (which k8s doesn't support).
  #
  # RECONCILE every run — do NOT skip-if-exists. A one-time mirror let the
  # platform-system copy go stale whenever the platform-ns source was rotated,
  # silently breaking SFTP auth (the gateway's internal-secret no longer matched
  # platform-api's). `kubectl apply` re-asserts the current source data
  # idempotently. At runtime, platform-api's reconcilePlatformSecretsMirror +
  # the gateway Deployment's Reloader annotation keep the two converged.
  kctl get secret -n platform platform-secrets -o yaml \
    | sed -E "s|namespace: platform$|namespace: platform-system|" \
    | grep -vE "resourceVersion|uid|creationTimestamp|ownerReferences" \
    | kctl apply -f - >/dev/null
  log "platform-secrets mirrored/reconciled to platform-system namespace."

  # Stalwart mail StatefulSet mounts a `stalwart-secrets` Secret with the
  # admin + master credentials. Without it, stalwart-mail-0 hangs in
  # CreateContainerConfigError. Historically this Secret was generated
  # at runtime by the backend's webmail-toggle action, but tenants on a
  # fresh cluster need the mail server pod to be UP before they can
  # toggle anything. Seed deterministic-but-random initial credentials
  # here; the operator can rotate via the admin panel later.
  kctl create namespace mail 2>/dev/null || true
  if kctl get secret -n mail stalwart-secrets &>/dev/null 2>&1; then
    log "stalwart-secrets already exists, skipping."
  else
    local stalwart_admin_pw stalwart_master_pw
    stalwart_admin_pw="$(openssl rand -base64 24 | tr -d '/+=' | head -c 32)"
    stalwart_master_pw="$(openssl rand -base64 24 | tr -d '/+=' | head -c 32)"
    kctl create secret generic stalwart-secrets \
      --namespace=mail \
      --from-literal=ADMIN_USER=admin \
      --from-literal=ADMIN_PASSWORD="$stalwart_admin_pw" \
      --from-literal=MASTER_USER=master \
      --from-literal=MASTER_PASSWORD="$stalwart_master_pw"
    log "stalwart-secrets created (admin/master credentials)."
    # Persist alongside admin-credentials so the operator can recover
    # them without scraping the Secret.
    install -m 600 -d /etc/platform 2>/dev/null || true
    # NOTE: heredoc terminator is UNQUOTED so ${stalwart_admin_pw} and
    # ${stalwart_master_pw} expand. Backticks inside the body would
    # trigger command substitution and emit "command not found"
    # warnings — comment text uses single quotes around literal strings
    # instead of backticks for that reason.
    cat > /etc/platform/stalwart-credentials <<STALWART_EOF
# Generated by bootstrap.sh — do not commit. Chmod 600. Rotate via the
# admin panel before going to production.
STALWART_ADMIN_USER=admin
STALWART_ADMIN_PASSWORD=${stalwart_admin_pw}
# Stalwart 0.16 IMAP master-auth requires the FQDN form (verified
# empirically: short 'master' returns AUTHENTICATIONFAILED).
# also CONFIRMED that Stalwart 0.16 blocks the.local TLD
# entirely on auth ('AUTHENTICATIONFAILED master.local' even with
# correct password + Admin role) — anchor the master Account under a
# real TLD instead.
# (final): DECOUPLED the master from the mail domain entirely.
# It now lives on the FIXED sentinel '${STALWART_MASTER_DOMAIN}' (real
# gTLD, Stalwart-accepted) so a mail-domain rename can never strand it
# (the old master@mail.<apex> was left dangling on rename + the Secret was
# never re-stamped — the staging mail-backup AUTHENTICATIONFAILED bug).
# The sentinel is reserved platform-side so no tenant can collide. Verified
# by a local Stalwart v0.16.9 spike that an Admin-role master here
# impersonates mailboxes in ANY Domain and survives mail-domain deletion.
STALWART_MASTER_USER=master@${STALWART_MASTER_DOMAIN}
STALWART_MASTER_PASSWORD=${stalwart_master_pw}
STALWART_EOF
    chmod 600 /etc/platform/stalwart-credentials
    log "Stalwart credentials persisted to /etc/platform/stalwart-credentials."
  fi

  # Valkey/Sentinel coordinator cache (k8s/base/valkey/) — the
  # StatefulSet's setup-config init container reads REDIS_PASSWORD from
  # this Secret to render the password into the rendered valkey.conf
  # + sentinel.conf at pod startup. Without it valkey-0 hangs in
  # Init:CreateContainerConfigError.
  #
  # Apply HA tier flips replicas 1↔3 via the storage-policy reconciler
  # (no per-replica Secret needed — all pods reference the same Secret).
  # The password is also embedded in the Stalwart Coordinator URL
  # written by provision_stalwart_master_user() once Stalwart is up.
  kctl create namespace redis-system 2>/dev/null || true
  if kctl get secret -n redis-system valkey-auth &>/dev/null 2>&1; then
    log "valkey-auth already exists, skipping."
  else
    local valkey_password
    valkey_password="$(openssl rand -hex 32)"
    kctl create secret generic valkey-auth \
      --namespace=redis-system \
      --from-literal=REDIS_PASSWORD="$valkey_password"
    kctl -n redis-system label secret valkey-auth \
      app=valkey app.kubernetes.io/part-of=hosting-platform --overwrite >/dev/null
    install -m 700 -d /etc/platform 2>/dev/null || true
    {
      echo "# Generated by bootstrap.sh — do not commit. Chmod 600."
      echo "# Used by: Valkey StatefulSet init container + Stalwart"
      echo "# Coordinator URL. Rotate by running:"
      echo "#   kubectl -n redis-system delete secret valkey-auth"
      echo "#   ./scripts/migrate-valkey-bootstrap.sh"
      echo "VALKEY_PASSWORD=${valkey_password}"
    } > /etc/platform/valkey-credentials
    chmod 600 /etc/platform/valkey-credentials
    log "valkey-auth created. Password persisted to /etc/platform/valkey-credentials."
  fi

  # The backend's db/seed.js refuses to seed the default admin user
  # unless ADMIN_PASSWORD is set in the platform-api pod env. Generate
  # one, inject as a Secret, and persist to /etc/platform/admin-credentials
  # on the node for the operator. Deployment/platform-api picks it up
  # via envFrom on this secret (see k8s/base/platform/api.yaml).
  #
  # Only for a platform that has never been installed. The backend deletes this
  # Secret once the first admin changes the password, so on a running platform
  # "Secret absent" is the NORMAL state — re-creating it there seeds a second
  # super_admin with a password sitting in a node file (production, a server
  # join). A lost admin password is scripts/admin-password-reset.sh.
  if kctl get secret -n platform platform-admin-seed &>/dev/null 2>&1; then
    log "Admin seed credentials already exist, skipping."
  elif kctl get deployment platform-api -n platform &>/dev/null 2>&1; then
    log "Platform already installed — not seeding a bootstrap admin (lost access: scripts/admin-password-reset.sh)."
  else
    local admin_email="${ADMIN_EMAIL:-admin@${PLATFORM_DOMAIN:-k8s-platform.test}}"
    local admin_password
    admin_password="$(openssl rand -base64 24 | tr -d '/+=' | head -c 20)"
    # Manifest on stdin, never --from-literal: the kctl transcript and `ps`
    # would otherwise carry the password.
    kctl apply -f - <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: platform-admin-seed
  namespace: platform
type: Opaque
stringData:
  ADMIN_EMAIL: "${admin_email}"
  ADMIN_PASSWORD: "${admin_password}"
EOF
    mkdir -p /etc/platform
    umask 077
    cat > /etc/platform/admin-credentials <<EOF
# Generated by bootstrap.sh — do not commit. Chmod 600. Remove after
# creating a real admin user via the Admin Panel.
ADMIN_EMAIL=$admin_email
ADMIN_PASSWORD=$admin_password
EOF
    chmod 600 /etc/platform/admin-credentials
    # Report the BRANDED path even though the write goes through the legacy one
    # (/etc/platform is an ADR-055 compat symlink to /etc/insula, so it is the
    # same file). The docs say /etc/insula; showing an operator a different path
    # here just makes them wonder which is real. The write itself is left on the
    # legacy path deliberately — other readers still reference it, and moving it
    # is a separate change with its own risk.
    log "Admin seed credentials written to /etc/insula/admin-credentials (root-only) — login ${admin_email}."
  fi

  # Phase 1 (RocksDB migration): mail-pg-app-credentials Secret removed.
  # Stalwart no longer uses CNPG PostgreSQL — the DataStore is RocksDB on
  # a local-path PVC (stalwart-rocksdb-data). No PG credentials needed.

  # Stalwart 0.16 admin credentials (stalwart-admin-creds).
  # Must exist BEFORE the stalwart-mail overlay is applied so that the
  # Deployment can inject STALWART_RECOVERY_ADMIN into the Stalwart process.
  # Format for recoveryAdmin: "admin:<password>" (Stalwart RECOVERY_ADMIN format).
  if kctl get secret -n mail stalwart-admin-creds &>/dev/null 2>&1; then
    log "stalwart-admin-creds already exists, skipping."
  else
    local stalwart_admin_pw
    # See entropy note on mail_pg_password above.
    stalwart_admin_pw="$(openssl rand -hex 32)"
    kctl create secret generic stalwart-admin-creds \
      --namespace=mail \
      --from-literal=adminPassword="$stalwart_admin_pw" \
      --from-literal=recoveryPassword="$stalwart_admin_pw" \
      --from-literal=recoveryAdmin="admin:${stalwart_admin_pw}"
    log "stalwart-admin-creds created."

    # Cross-namespace mirror — platform-api mounts this Secret at
    # /etc/stalwart-creds/ to read ADMIN_SECRET_PLAIN. Without it, the
    # rotation route 500s with "Stalwart admin password is not
    # configured". The rotation flow keeps this in sync via the
    # mirrorSecretName/mirrorNamespace options on rotate-jmap.ts.
    kctl create namespace platform 2>/dev/null || true
    if kctl get secret -n platform platform-stalwart-creds &>/dev/null 2>&1; then
      log "platform-stalwart-creds already exists, skipping mirror."
    else
      kctl create secret generic platform-stalwart-creds \
        --namespace=platform \
        --from-literal=adminPassword="$stalwart_admin_pw" \
        --from-literal=ADMIN_SECRET_PLAIN="$stalwart_admin_pw"
      log "platform-stalwart-creds (mirror) created in platform namespace."
    fi

    mkdir -p /etc/platform
    cat > /etc/platform/stalwart-mail-credentials <<STALWART016_EOF
# Generated by bootstrap.sh — do not commit. Chmod 600.
# Rotate via admin panel after first login.
STALWART_V016_ADMIN_PASSWORD=${stalwart_admin_pw}
STALWART016_EOF
    chmod 600 /etc/platform/stalwart-mail-credentials
    log "Stalwart v016 credentials persisted to /etc/platform/stalwart-mail-credentials."
  fi

  # Mail-stack shared secret (mail-secrets).
  # Webmail is always deployed alongside Stalwart on staging+production,
  # so its operator-bootstrap state lives next to Stalwart's.
  #
  # Renamed from `roundcube-secrets` → `mail-secrets` because
  # the Secret is consumed by far more than Roundcube: every component
  # that does Stalwart master-proxy auth (platform-api, tenant-bundle
  # mailbox Jobs, mail-imapsync, the migration scripts) reads
  # STALWART_MASTER_PASSWORD from it. The Roundcube-specific keys
  # (ROUNDCUBEMAIL_DES_KEY, ROUNDCUBEMAIL_DB_*) coexist for now —
  # splitting them out would force a Roundcube pod-restart on every
  # master-password rotation, which is undesirable.
  #
  # NOTE: no upgrade migration here. The pre- servers (testing
  # + staging) are patched imperatively at rename time:
  #   kubectl -n mail get secret roundcube-secrets -o json \
  #     | jq '.metadata = {name:"mail-secrets",namespace:"mail",labels:(.metadata.labels//{})}' \
  #     | kubectl apply -f -
  #   kubectl rollout restart -n mail deploy/roundcube deploy/stalwart-mail
  #   # Then delete the old Secret once new pods are Ready:
  #   kubectl delete secret -n mail roundcube-secrets
  #
  # 8 keys consumed by k8s/base/roundcube/deployment.yaml + platform-api:
  #   JWT_AUTH_SECRET            — must equal platform-api WEBMAIL_JWT_SECRET
  #   STALWART_MASTER_USER       — Stalwart master-auth user (created later
  #                                via JMAP)
  #   STALWART_MASTER_PASSWORD   — Stalwart master-auth cleartext password
  #   ROUNDCUBEMAIL_DES_KEY      — symmetric key for cred-at-rest in PG
  #   ROUNDCUBEMAIL_DB_HOST/PORT/NAME/USER/PASSWORD — platform CNPG
  #
  # The PG `roundcube` database+role is created in create_roundcube_db()
  # below (separate fn so it can run after CNPG is up but before
  # Roundcube starts).
  if kctl get secret -n mail mail-secrets &>/dev/null 2>&1; then
    log "mail-secrets already exists, skipping."
  else
    local rc_jwt rc_des rc_master_pw rc_db_pw
    rc_jwt="$(openssl rand -hex 32)"
    rc_des="$(openssl rand -base64 24)"
    rc_master_pw="$(openssl rand -hex 32)"
    rc_db_pw="$(openssl rand -hex 32)"
    kctl create secret generic mail-secrets \
      --namespace=mail \
      --from-literal=JWT_AUTH_SECRET="$rc_jwt" \
      --from-literal=STALWART_MASTER_USER="master@${STALWART_MASTER_DOMAIN}" \
      --from-literal=STALWART_MASTER_PASSWORD="$rc_master_pw" \
      --from-literal=ROUNDCUBEMAIL_DES_KEY="$rc_des" \
      --from-literal=ROUNDCUBEMAIL_DB_HOST="system-db-rw.platform.svc.cluster.local" \
      --from-literal=ROUNDCUBEMAIL_DB_PORT="5432" \
      --from-literal=ROUNDCUBEMAIL_DB_NAME="roundcube" \
      --from-literal=ROUNDCUBEMAIL_DB_USER="roundcube" \
      --from-literal=ROUNDCUBEMAIL_DB_PASSWORD="$rc_db_pw"
    log "mail-secrets created."

    # Mirror the JWT secret into platform-api's namespace so the
    # /api/v1/admin/mail/sso?to= flow signs tokens with the same
    # secret Roundcube validates. Without this mirror, SSO links
    # 401 immediately because the JWT is signed with the platform
    # API's main JWT_SECRET (different value, different purpose).
    if kctl get secret -n platform platform-webmail-jwt &>/dev/null 2>&1; then
      log "platform-webmail-jwt already exists, skipping mirror."
    else
      kctl create secret generic platform-webmail-jwt \
        --namespace=platform \
        --from-literal=WEBMAIL_JWT_SECRET="$rc_jwt"
      log "platform-webmail-jwt (mirror) created in platform namespace."
    fi

    cat > /etc/platform/roundcube-credentials <<RCEOF
# Generated by bootstrap.sh — do not commit. Chmod 600.
ROUNDCUBE_DB_PASSWORD=${rc_db_pw}
ROUNDCUBE_STALWART_MASTER_PASSWORD=${rc_master_pw}
RCEOF
    chmod 600 /etc/platform/roundcube-credentials
    log "Webmail credentials persisted to /etc/platform/roundcube-credentials."
    log "NOTE: the database of the alternative webmail engine (Roundcube) is created"
    log "      by create_roundcube_db() once the platform CNPG cluster is Ready."
    log "      Stalwart master user must be provisioned via JMAP (run after"
    log "      Stalwart pod is Ready); see docs/operations/STALWART_DEPLOYMENT.md."
  fi

  # ADR-039 Phase 8 — Bulwark webmail secrets.
  #
  # Stalwart master credentials are NO LONGER mirrored
  # into bulwark-secrets. Bulwark's Deployment env reads
  # STALWART_MASTER_USER + STALWART_MASTER_PASSWORD directly from
  # `mail-secrets` (same Secret Roundcube + tenant-bundle Jobs use)
  # and the Deployment's Reloader annotation watches both bulwark-secrets
  # AND mail-secrets so rotation rolls Bulwark automatically. The old
  # mirror drifted on every rotateWebmailMasterPassword call
  # (which only patches mail-secrets), breaking Bulwark JMAP auth.
  #
  # bulwark-secrets now contains Bulwark-specific keys only:
  #
  #   BULWARK_JWT_AUTH_SECRET           — INDEPENDENT random secret
  #                                       (NOT shared with Roundcube's
  #                                       JWT_AUTH_SECRET — security
  #                                       review C1: distinct keys per
  #                                       engine prevent cross-engine
  #                                       token replay). Mirrored into
  #                                       platform-api as
  #                                       BULWARK_WEBMAIL_JWT_SECRET.
  #   ADMIN_PASSWORD                    — Bulwark /admin/login
  #   SESSION_SECRET                    — cookie encryption key
  if kctl get secret -n mail bulwark-secrets &>/dev/null 2>&1; then
    log "bulwark-secrets already exists, skipping initial provision."
  else
    local bw_admin_pw bw_session bw_jwt
    bw_admin_pw="$(openssl rand -hex 16)"
    bw_session="$(openssl rand -base64 32 | tr -d '\n')"
    # Independent HMAC secret — NOT the same as Roundcube's.
    bw_jwt="$(openssl rand -hex 32)"
    kctl create secret generic bulwark-secrets --namespace=mail \
      --from-literal=ADMIN_PASSWORD="$bw_admin_pw" \
      --from-literal=SESSION_SECRET="$bw_session" \
      --from-literal=BULWARK_JWT_AUTH_SECRET="$bw_jwt"
    log "bulwark-secrets created (Bulwark-specific keys only; Stalwart master credentials sourced from mail-secrets at runtime)."
    # Mirror the Bulwark HMAC into a platform-api Secret so the API
    # signs with the matching key. Separate Secret keeps Bulwark and
    # platform-api Secrets independent for reloader-driven rotation.
    if ! kctl get secret -n platform platform-bulwark-jwt &>/dev/null 2>&1; then
      kctl create secret generic platform-bulwark-jwt --namespace=platform \
        --from-literal=BULWARK_WEBMAIL_JWT_SECRET="$bw_jwt"
      log "platform-bulwark-jwt created in platform ns (mirrors bulwark HMAC)."
    fi
    cat >> /etc/platform/roundcube-credentials <<BWEOF
# ADR-039 — Bulwark webmail admin (Bulwark's own admin dashboard at /admin/)
BULWARK_ADMIN_PASSWORD=${bw_admin_pw}
BWEOF
    unset bw_admin_pw bw_session bw_jwt
  fi

  # Idempotent migration: a cluster bootstrapped before the upstream
  # impersonation route shipped has the legacy `bulwark-impersonator-
  # secrets` Secret and a `bulwark-secrets` missing the three new
  # keys. Detect that state and migrate forward.
  if kctl get secret -n mail bulwark-secrets &>/dev/null 2>&1; then
    local has_jwt_key
    has_jwt_key="$(kctl get secret -n mail bulwark-secrets \
      -o jsonpath='{.data.BULWARK_JWT_AUTH_SECRET}' 2>/dev/null || true)"
    if [[ -z "$has_jwt_key" ]]; then
      log "Migrating bulwark-secrets: adding BULWARK_JWT_AUTH_SECRET (upstream impersonation route)."
      local mig_jwt
      mig_jwt="$(openssl rand -hex 32)"
      # STALWART_MASTER_USER/PASSWORD are NO LONGER mirrored
      # here. Deployment env reads them directly from mail-secrets.
      local mig_patch
      mig_patch=$(cat <<PATCH
stringData:
  BULWARK_JWT_AUTH_SECRET: "${mig_jwt}"
PATCH
      )
      printf '%s' "$mig_patch" | kctl patch secret -n mail bulwark-secrets \
        --type=merge --patch-file=/dev/stdin
      log "bulwark-secrets migrated — pod restart will pick up new envs."
      # Mirror to platform-api
      if ! kctl get secret -n platform platform-bulwark-jwt &>/dev/null 2>&1; then
        kctl create secret generic platform-bulwark-jwt --namespace=platform \
          --from-literal=BULWARK_WEBMAIL_JWT_SECRET="$mig_jwt"
        log "platform-bulwark-jwt created (matches migrated bulwark HMAC)."
      fi
      unset mig_jwt mig_patch
    fi
  fi

  # dead-key cleanup on existing clusters. Remove the
  # legacy BULWARK_STALWART_MASTER_USER/PASSWORD keys from
  # bulwark-secrets so the drift surface is gone (Bulwark now reads
  # those values from mail-secrets directly).
  #
  # `kubectl apply` would not work here: Secrets without the
  # `kubectl.kubernetes.io/last-applied-configuration` annotation
  # (which bootstrap-created Secrets lack) get THREE-WAY-MERGED on
  # apply, and removed keys are preserved instead of deleted. JSON-Patch
  # op:remove is the only reliable way to delete a `.data.<key>` entry.
  # Build the patch list from only-present keys so we never hit a 422
  # for an already-removed key.
  if kctl get secret -n mail bulwark-secrets &>/dev/null 2>&1; then
    local has_legacy_user has_legacy_pw
    has_legacy_user="$(kctl get secret -n mail bulwark-secrets \
      -o jsonpath='{.data.BULWARK_STALWART_MASTER_USER}' 2>/dev/null || true)"
    has_legacy_pw="$(kctl get secret -n mail bulwark-secrets \
      -o jsonpath='{.data.BULWARK_STALWART_MASTER_PASSWORD}' 2>/dev/null || true)"
    local -a cleanup_ops=()
    if [[ -n "$has_legacy_user" ]]; then
      cleanup_ops+=('{"op":"remove","path":"/data/BULWARK_STALWART_MASTER_USER"}')
    fi
    if [[ -n "$has_legacy_pw" ]]; then
      cleanup_ops+=('{"op":"remove","path":"/data/BULWARK_STALWART_MASTER_PASSWORD"}')
    fi
    if (( ${#cleanup_ops[@]} > 0 )); then
      log "Cleaning up legacy mirror keys from bulwark-secrets (Bulwark now reads from mail-secrets directly)."
      local cleanup_patch
      cleanup_patch="$(IFS=,; printf '[%s]' "${cleanup_ops[*]}")"
      kctl patch secret -n mail bulwark-secrets --type=json -p "$cleanup_patch" >/dev/null
    fi
  fi

  # Legacy cleanup: the bulwark-impersonator-secrets Secret was used
  # by the retired sidecar. Safe to delete on fresh-bootstrap paths
  # (Flux reconciler no longer ships the sidecar manifests).
  if kctl get secret -n mail bulwark-impersonator-secrets &>/dev/null 2>&1; then
    log "Deleting legacy bulwark-impersonator-secrets Secret (sidecar retired)."
    kctl delete secret -n mail bulwark-impersonator-secrets --ignore-not-found
  fi
}

create_platform_configmap() {
  log "Creating platform-config ConfigMap (environment=${PLATFORM_ENV})..."

  # ClusterIssuer selection — auto-promote LE staging → LE prod when the
  # operator's --domain apex resolves to THIS server's public IP(s).
  # See select_cluster_issuer() comment for full algorithm.
  local issuer_name
  issuer_name=$(select_cluster_issuer "${PLATFORM_DOMAIN:-}" "${PLATFORM_ENV}")
  log "ClusterIssuer for platform-config: ${issuer_name}"

  # Extra CA trust bundle for platform-api's server-side https clients — see
  # k8s/base/backend-deployment.yaml (NODE_EXTRA_CA_CERTS + the optional
  # platform-extra-ca-trust mount). Created imperatively (NOT in the Flux overlay) so its
  # contents survive reconciles and a later imperative update (the VM tier populates it
  # with the run's Pebble root post-bootstrap). Empty by default: platform-api then trusts
  # only its built-in roots (public-LE clusters), and an EMPTY bundle avoids a Node
  # "missing NODE_EXTRA_CA_CERTS file" warning. --trust-ca <pem> seeds a private/test root.
  local extra_ca_src=/dev/null
  [[ -n "${TRUST_CA_FILE:-}" && -f "${TRUST_CA_FILE}" ]] && extra_ca_src="${TRUST_CA_FILE}"
  kctl create secret generic platform-extra-ca-trust --namespace=platform \
    --from-file=ca-bundle.crt="${extra_ca_src}" --dry-run=client -o yaml | kctl apply -f - >/dev/null
  # Mirror into the mail namespace: Bulwark (mail ns) makes the same server-side https fetch
  # to Stalwart JMAP and needs the identical extra-CA trust (NODE_EXTRA_CA_CERTS + the
  # optional mount in k8s/base/bulwark/deployment.yaml). Cross-namespace secret mounts are
  # not allowed, so each namespace carries its own copy. Best-effort: the mount is optional.
  kctl create secret generic platform-extra-ca-trust --namespace=mail \
    --from-file=ca-bundle.crt="${extra_ca_src}" --dry-run=client -o yaml | kctl apply -f - >/dev/null 2>&1 || true
  log "platform-extra-ca-trust secret ready ($([[ "$extra_ca_src" == /dev/null ]] && echo 'empty — built-in roots only' || echo "seeded from ${TRUST_CA_FILE}"))."
  seed_release_source_configmap
  # Stalwart trusts only its system store, rebuilt from this Secret by the stalwart-extra-ca
  # component's init container. It must exist BEFORE the Stalwart pod first starts: the
  # bootstrap's own Stalwart configure creates the ACME provider, and that fails with a
  # transport error ("error sending request for url …/directory") when Stalwart cannot
  # verify a private ACME CA — leaving the mail listener on a self-signed certificate.
  # Only with --trust-ca: without the Secret the component stays inert (image roots only).
  if [[ "$extra_ca_src" != /dev/null ]]; then
    if kctl create secret generic stalwart-extra-ca --namespace=mail \
         --from-file=trust-ca.crt="${extra_ca_src}" --dry-run=client -o yaml | kctl apply -f - >/dev/null 2>&1; then
      log "stalwart-extra-ca secret seeded from ${TRUST_CA_FILE} (Stalwart trusts it for its ACME CA)."
    else
      warn "could not create stalwart-extra-ca in the mail namespace — Stalwart will not trust ${TRUST_CA_FILE}; the mail certificate cannot come from that CA."
    fi
  fi

  # Support-email default: reuse the operator's ACME email if available —
  # that's already a verified contact address, and the operator typically
  # wants support requests to route to them on a fresh install. Override
  # post-install via the System Settings UI.
  local support_email="${SUPPORT_EMAIL:-${ACME_EMAIL:-}}"
  local platform_name_value="${PLATFORM_NAME:-Hosting Platform}"

  kctl create configmap platform-config \
    --namespace=platform \
    --from-literal=environment="$PLATFORM_ENV" \
    --from-literal=version="0.0.0" \
    --from-literal=default-storage-class="${DEFAULT_STORAGE_CLASS:-longhorn}" \
    --from-literal=cluster-issuer-name="$issuer_name" \
    --from-literal=ingress-base-domain="${PLATFORM_DOMAIN:-}" \
    --from-literal=platform-base-domain="${PLATFORM_DOMAIN:-}" \
    --from-literal=ingress-default-ipv4="${PUBLIC_IP:-}" \
    --from-literal=api-url="https://api.${PLATFORM_DOMAIN:-localhost}" \
    --from-literal=admin-url="https://admin.${PLATFORM_DOMAIN:-localhost}" \
    --from-literal=tenant-url="https://tenant.${PLATFORM_DOMAIN:-localhost}" \
    --from-literal=cors-origins="https://admin.${PLATFORM_DOMAIN:-localhost},https://tenant.${PLATFORM_DOMAIN:-localhost}" \
    --from-literal=support-email="$support_email" \
    --from-literal=support-url="${SUPPORT_URL:-}" \
    --from-literal=platform-name="$platform_name_value" \
    --from-literal=platform-tls-secret-name="${PLATFORM_TLS_SECRET_NAME:-platform-tls}" \
    `# Passkey/WebAuthn RP config — derived from --domain so a fresh` \
    `# install Just Works without anyone needing to run` \
    `# set-overlay-apex.sh on a separate overlay. RP_ID is the` \
    `# registrable suffix shared by admin + tenant panels (the apex);` \
    `# ORIGINS is the CSV of fully-qualified panel URLs. Per-overlay` \
    `# overrides remain possible via overlays/<env>/platform-config-patch.yaml.` \
    --from-literal=passkey-rp-id="${PLATFORM_DOMAIN:-localhost}" \
    --from-literal=passkey-rp-name="$platform_name_value" \
    --from-literal=passkey-origins="https://admin.${PLATFORM_DOMAIN:-localhost},https://tenant.${PLATFORM_DOMAIN:-localhost}" \
    `# Admin node-terminal (ADR-041 — privileged root shell on cluster` \
    `# nodes via nsenter into host PID 1). super_admin-only, 30-min` \
    `# step-up freshness, fully audited. ON in ALL environments incl.` \
    `# production (operator decision 2026-07-24): it's the break-glass` \
    `# shell operators need, HA-safe with no stickiness config (wsToken` \
    `# validated against the Postgres node_terminal_sessions table, any` \
    `# replica serves any session). Matches the production overlay's` \
    `# platform-config-patch.yaml. See docs/operations/NODE_TERMINAL.md.` \
    --from-literal=node-terminal-enabled="true" \
    `# Allowlist for publicWssOrigin — host portion of cors-origins.` \
    `# Belt-and-braces against X-Forwarded-Host spoofing.` \
    --from-literal=platform-public-hosts="admin.${PLATFORM_DOMAIN:-localhost},tenant.${PLATFORM_DOMAIN:-localhost}" \
    --dry-run=client -o yaml | kctl apply -f -

  # Stalwart's ACME directory, read by stalwart-domain-reconciler.
  #
  # A DEDICATED ConfigMap, deliberately not a platform-config key: platform-config
  # ships in k8s/base and is owned by Flux, which overwrites bootstrap's value on
  # the next reconcile. That cost VM run 1f0c03dd its mail cert — bootstrap wrote
  # the key, Flux reconciled it away, and the reconciler then created a permanent
  # LET'S ENCRYPT provider because AcmeProvider.directory is read-only once set.
  # Nothing in k8s/ ships platform-mail-acme, so what bootstrap writes here stays.
  #
  # Only written when non-empty: an absent ConfigMap leaves the optional env unset
  # and the reconciler uses its own public-LE default, exactly as before.
  if [[ -n "${STALWART_ACME_DIRECTORY:-}" ]]; then
    log "Seeding platform-mail-acme ConfigMap (directory=${STALWART_ACME_DIRECTORY})..."
    kctl create configmap platform-mail-acme \
      --namespace=platform \
      --from-literal=directory="${STALWART_ACME_DIRECTORY}" \
      --dry-run=client -o yaml | kctl apply -f -
  fi
  log "platform-config ConfigMap applied (issuer=${issuer_name})."

  # --acme-server: override the RECONCILER's cert issuers too. platform-api creates most
  # platform Certificates (admin/tenant/dex/per-tenant) itself via issuer-selector.ts, which
  # reads CERT_ISSUER_* env (LE defaults) — NOT the Flux CLUSTER_ISSUER_NAME. So without this
  # the custom ACME issuer signs only the Flux/overlay certs; the reconciler-made ones still
  # try LE and fail on the private apex. The backend Deployment maps these keys to
  # CERT_ISSUER_* env (optional). Key on ACME_SERVER OR the acme-custom-http01 ClusterIssuer's
  # existence — ACME_SERVER has been seen EMPTY here despite the issuer being created earlier
  # this run, which silently skipped this patch and left every reconciler cert on LE (VM tier
  # platform-ingress/dex/webmail stuck on LE → smoke gate rc=60). The issuer is
  # created in install_cert_manager, before this function, so its existence is reliable here.
  if [[ -n "${ACME_SERVER:-}" ]] || kctl get clusterissuer acme-custom-http01 >/dev/null 2>&1; then
    kctl patch configmap platform-config -n platform --type merge -p \
      '{"data":{"cert-issuer-staging-http01":"acme-custom-http01","cert-issuer-prod-http01":"acme-custom-http01","cert-issuer-fallback":"acme-custom-http01"}}' >/dev/null 2>&1 || true
    log "  reconciler cert issuers overridden → acme-custom-http01 (signs via the custom ACME server)."
  fi
}

generate_operator_recipient() {
  # The operator holds the age private key that decrypts backup bundles.
  # The public half (recipient) goes into the platform-operator-recipient
  # ConfigMap; the secrets-backup CronJob reads it and encrypts-to-many
  # without ever needing the private key on-cluster.
  #
  # Idempotent: if the ConfigMap already exists and --force-rotate-
  # operator-key was NOT passed, leave everything alone. Re-running the
  # bootstrap must not regenerate the key by accident — that would
  # invalidate every pre-existing backup.
  #
  # Public OSS repo: the private key MUST NOT be persisted anywhere on
  # disk. We print it to stderr with loud banners and rely on the
  # operator to capture it. `age-keygen` writes to a tmpfile under
  # /dev/shm so it never hits non-volatile storage even briefly.
  log "Configuring operator age recipient..."

  if [[ "$FORCE_ROTATE_OPERATOR_KEY" != true ]] && kctl get configmap platform-operator-recipient -n platform >/dev/null 2>&1; then
    log "platform-operator-recipient ConfigMap already exists, skipping (use --force-rotate-operator-key to regenerate)."
    return 0
  fi

  local recipient=""
  if [[ -n "$OPERATOR_AGE_RECIPIENT" ]]; then
    # Operator supplied the public half — validate shape and use as-is.
    # Accept comma-separated list for team-held multi-recipient setups.
    local part
    IFS=',' read -ra _parts <<< "$OPERATOR_AGE_RECIPIENT"
    for part in "${_parts[@]}"; do
      part="${part# }"; part="${part% }"
      if [[ ! "$part" =~ ^age1[a-z0-9]{48,}$ ]]; then
        error "Invalid age recipient: '${part}'. Expected an 'age1...' Bech32 string."
      fi
    done
    recipient="$OPERATOR_AGE_RECIPIENT"
    log "Using operator-provided recipient(s) — no keypair generated."
  else
    if ! command -v age-keygen >/dev/null 2>&1; then
      error "age-keygen not found on PATH. Run install_packages first, or install the 'age' package."
    fi
    # Capture age-keygen output directly from stdout — no tmpfile in
    # /dev/shm. Avoids the rm-then-recreate TOCTOU window where another
    # local process could win the race on a world-writable /dev/shm
    # (mode 1777). age-keygen writes both the private key and a
    # `# public key:` comment line to stdout when invoked without -o.
    local keygen_out=""
    if ! keygen_out="$(age-keygen 2>/dev/null)"; then
      error "age-keygen failed."
    fi
    recipient="$(printf '%s\n' "$keygen_out" | grep -E '^# public key:' | awk '{print $NF}')"
    local private_key=""
    private_key="$(printf '%s\n' "$keygen_out" | grep -v '^#')"
    keygen_out=""  # release intermediate copy
    if [[ -z "$recipient" || -z "$private_key" ]]; then
      private_key=""
      error "age-keygen produced empty key material — refusing to continue."
    fi

    # Persist the generated private key to a 0600 file — operator
    # retrieves it via `make secrets-fetch` (or scp directly) and is
    # responsible for deleting it from the host once stored offline.
    # NEVER printed to stdout/stderr/log to keep secrets out of
    # journald, terminal scrollback, CI logs, etc.
    local key_dir="${MARKER_DIR}/operator-key"
    mkdir -p "$key_dir"
    chmod 700 "$key_dir"
    local key_path="${key_dir}/operator-private.key"
    local recipient_path="${key_dir}/operator-recipient.pub"
    {
      echo "# created: $(date -u +%FT%TZ) (bootstrap-generated on $(hostname))"
      echo "# public key: ${recipient}"
      echo "${private_key}"
    } > "$key_path"
    chmod 600 "$key_path"
    printf '%s\n' "$recipient" > "$recipient_path"
    chmod 644 "$recipient_path"

    # Stash unset to avoid lingering in the bash variable space.
    private_key=""

    # File-only notification — values are NOT echoed.
    log "Operator age key generated."
    log "  private key:  ${key_path}        (mode 0600 — copy offline + delete)"
    log "  recipient:    ${recipient_path}  (mode 0644 — safe to share)"
    log "  See docs/operations/SECRETS_LIFECYCLE.md for retrieval steps."
  fi

  # ConfigMap is intentionally simple — a single `recipient` key the
  # secrets-backup CronJob reads into $OPERATOR_RECIPIENT. Replace-ok
  # because a rotation is expected to be deliberate (the existence-gate
  # at the top of this function handles the idempotent no-op path).
  kctl create configmap platform-operator-recipient \
    --namespace=platform \
    --from-literal=recipient="$recipient" \
    --dry-run=client -o yaml | kctl apply -f -
  log "platform-operator-recipient ConfigMap applied."
}

# stdin: the allowlist YAML. stdout: its entries as a JSON array ([] when there
# are none). Fails when it cannot be read, so the caller can say so: an error
# taken for "no entries" restores Secrets the operator chose to leave out.
# Same expression as k8s/base/backup/secrets-backup-cronjob.yaml.
skip_at_restore_to_json() {
  yq -o=json '.entries // []' 2>/dev/null \
    | jq -cse 'if length == 1 and (.[0] | type == "array" and all(type == "object" and (.namespace | type) == "string" and (.name | type) == "string")) then .[0] else error("not a list of Secrets") end' 2>/dev/null
}

# Tier-1 bootstrap secrets bundle. Tars all platform-namespace
# Secrets that bootstrap created, age-encrypts to the operator
# recipient, and writes to /var/lib/hosting-platform/. This is the
# offline-recovery artifact the operator scp's after install.
#
# Idempotent: re-running creates a NEW timestamped bundle alongside
# any existing ones. Old bundles are left in place — the operator
# can prune after confirming offline storage.
#
# Outputs ONLY file paths to the log. Never echoes secret content.
bundle_bootstrap_secrets() {
  if ! command -v age >/dev/null 2>&1; then
    warn "age binary not found — skipping bootstrap secrets bundle. Run install_packages."
    return 0
  fi

  local recipient
  recipient=$(kctl get configmap -n platform platform-operator-recipient \
    -o jsonpath='{.data.recipient}' 2>/dev/null || true)
  if [[ -z "$recipient" ]]; then
    warn "platform-operator-recipient ConfigMap missing — skipping bootstrap secrets bundle."
    return 0
  fi

  local bundle_dir="${MARKER_DIR}/bundles"
  mkdir -p "$bundle_dir"
  chmod 700 "$bundle_dir"

  local stamp
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  local out="${bundle_dir}/bootstrap-secrets-${stamp}.tar.age"

  # Stage to /dev/shm so cleartext doesn't hit the root filesystem.
  # Trap-based cleanup ensures we wipe the staging dir even if a
  # later step calls error() (which exit 1's mid-function).
  #
  # The trap fires once on RETURN (function exits normally) and again
  # on EXIT (whole script exits). On EXIT, `$stage` (a function-local)
  # is out of scope, so under `set -u` the bare `$stage` reference
  # would print "stage: unbound variable". `${stage:-}` defaults to
  # empty in that case — the [[ -n ]] guard then short-circuits cleanly.
  # Hoist `stage` out of `local` so the trap (which runs in the parent
  # shell context on EXIT) can still see the value it was set to.
  _bundle_cleanup() {
    local s="${stage:-}"
    if [[ -n "$s" && -d "$s" ]]; then
      find "$s" -type f -exec sh -c ': > "$1"' _ {} \; 2>/dev/null || true
      rm -rf "$s"
      stage=""  # idempotent — second trap fire (EXIT after RETURN) no-ops
    fi
  }
  stage=""
  trap _bundle_cleanup RETURN EXIT
  stage=$(mktemp -d --tmpdir=/dev/shm bootstrap-bundle.XXXXXX 2>/dev/null \
    || mktemp -d)
  chmod 700 "$stage"

  # Bundle-everything redesign: list ALL Secrets, filter via the
  # shared denylist (mirrors backend/src/modules/system-backup/
  # secrets-denylist.ts), tag each survivor with its restore tier.
  # No hardcoded allowlist — the cluster's actual Secret inventory
  # IS the bundle contents.
  if ! command -v jq >/dev/null 2>&1; then
    warn "jq binary not found — skipping bundle. Run install_packages."
    return 0
  fi
  local denylist_jq
  denylist_jq="$(cd "$(dirname "$0")" && pwd)/lib/secrets-denylist.jq"
  if [[ ! -r "$denylist_jq" ]]; then
    warn "secrets-denylist.jq not found at ${denylist_jq} — skipping bundle."
    return 0
  fi

  # Namespace → restore tier mirror of secrets-tiers.ts. Drift caught
  # by scripts/ci-secrets-denylist-check.sh.
  local tier_jq='
    def tier_for_namespace($ns):
      if ($ns | IN("platform","platform-system","mail","longhorn-system","cnpg-system","cert-manager","dex","oauth2-proxy","traefik","crowdsec")) then "tier-1-platform"
      elif ($ns | test("^tenant-.+")) then "tier-2-tenant"
      else "unclassified"
      end ;
    .'

  # Optional: read skip-at-restore from the in-cluster ConfigMap so
  # operator decisions ride along in MANIFEST.json. Absent CM → [].
  # kubectl is never piped into yq: without yq (its download can fall back)
  # the SIGPIPE would end the bootstrap under `pipefail`, before the bundle.
  local skip_at_restore_json='[]'
  local _allowlist_yaml
  if ! _allowlist_yaml=$(kctl get configmap -n platform-system secrets-audit-allowlist \
         --ignore-not-found -o jsonpath='{.data.allowlist\.yaml}' 2>/dev/null) \
     || { [[ -n "$_allowlist_yaml" ]] \
          && ! skip_at_restore_json=$(printf '%s\n' "$_allowlist_yaml" | skip_at_restore_to_json); }; then
    warn "Could not read ConfigMap platform-system/secrets-audit-allowlist: this bundle has no skip-at-restore list, so a restore applies those Secrets too."
    skip_at_restore_json='[]'
  fi

  local count=0
  local manifest_json="${stage}/MANIFEST.json"
  local entries_json_file="${stage}/.entries.json"
  echo '[]' > "$entries_json_file"

  # Stream all Secrets through the denylist filter, write each survivor's
  # YAML to the stage dir + compute sha256, accumulate entries[]. If
  # jq fails (malformed input from kubectl), error loudly — silent
  # empty-bundle on bootstrap is a DR-readiness bug, not a non-event.
  local stream
  if ! stream=$(kctl get secrets -A -o json 2>/dev/null | jq -c -f "$denylist_jq" 2>&1); then
    error "Failed to list/filter secrets via jq: $stream"
  fi
  if [[ -z "$stream" ]]; then
    warn "kubectl get secrets returned no items — bundle will be empty (cluster appears bare)"
  fi
  while IFS= read -r decision; do
    [[ -z "$decision" ]] && continue
    local d_denied d_ns d_name d_type
    d_denied=$(echo "$decision" | jq -r '.decision.denied')
    [[ "$d_denied" == "true" ]] && continue
    d_ns=$(echo "$decision" | jq -r '.namespace')
    d_name=$(echo "$decision" | jq -r '.name')
    d_type=$(echo "$decision" | jq -r '.type')
    local out_file="${stage}/${d_ns}__${d_name}.yaml"
    if ! kctl get secret -n "$d_ns" "$d_name" -o yaml \
        | yq 'del(.metadata.uid, .metadata.resourceVersion, .metadata.creationTimestamp,
                  .metadata.managedFields, .metadata.ownerReferences, .metadata.annotations,
                  .metadata.generation, .metadata.selfLink)' > "$out_file" 2>/dev/null; then
      # Fall back to raw kubectl output if yq is unavailable; restore
      # tooling has its own server-side fields to ignore.
      kctl get secret -n "$d_ns" "$d_name" -o yaml > "$out_file" 2>/dev/null || { rm -f "$out_file"; continue; }
    fi
    local sha
    sha=$(sha256sum "$out_file" | awk '{print $1}')
    local tier
    tier=$(echo "{\"ns\":\"$d_ns\"}" | jq -r "$tier_jq | tier_for_namespace(.ns)")
    jq --arg ns "$d_ns" --arg name "$d_name" --arg type "$d_type" \
       --arg tier "$tier" --arg sha "$sha" \
       '. + [{namespace: $ns, name: $name, type: $type, restoreTier: $tier, sha256OfYaml: $sha}]' \
       "$entries_json_file" > "${entries_json_file}.tmp" && mv "${entries_json_file}.tmp" "$entries_json_file"
    count=$((count+1))
  done <<< "$stream"

  # Write v2 MANIFEST.json + MANIFEST.txt
  jq -n --argjson entries "$(cat "$entries_json_file")" \
        --argjson skip "$skip_at_restore_json" \
        --arg ts "$(date -u +%FT%TZ)" \
        --arg recipient "$recipient" \
        --arg host "$(hostname)" \
        '{
           bundleFormat: 2,
           generatedAt: $ts,
           generator: "bootstrap.sh",
           operatorRecipient: $recipient,
           clusterHostname: $host,
           entries: ($entries | sort_by(.namespace, .name)),
           skipAtRestore: $skip
         }' > "$manifest_json"
  rm -f "$entries_json_file"

  local manifest="${stage}/MANIFEST.txt"
  {
    echo "secrets bundle (v2 — bundle-everything)"
    echo "generator:   bootstrap.sh"
    echo "cluster:     $(hostname)"
    echo "created:     $(date -u +%FT%TZ)"
    echo "recipient:   ${recipient}"
    echo "entries:     ${count}"
    echo ""
    echo "contents (see MANIFEST.json for tier classification):"
    jq -r '.entries[] | "  \(.namespace)/\(.name)  [\(.restoreTier)]"' "$manifest_json"
  } > "$manifest"

  if [[ $count -eq 0 ]]; then
    rm -rf "$stage"
    warn "No secrets to bundle — skipping."
    return 0
  fi

  # tar + age in a pipeline (no intermediate plaintext tar on disk).
  # Use bash's pipefail-set elsewhere isn't enabled in this script's
  # parent set -e; explicitly capture pipe status.
  if ! ( set -o pipefail; tar -C "$stage" -cf - . | age -r "$recipient" -o "$out" 2>/dev/null ); then
    error "Failed to create bootstrap secrets bundle at ${out}."
  fi
  chmod 600 "$out"
  # Trap _bundle_cleanup wipes $stage on RETURN/EXIT — no manual rm needed here.

  log "Bootstrap secrets bundle written:"
  log "  ${out}  (${count} item(s), age-encrypted to operator recipient)"
  log "  Retrieve via: make secrets-fetch HOST=root@<this-server>"
  log "  See docs/operations/SECRETS_LIFECYCLE.md"
}

# Block until every admission webhook used by the platform overlay has
# at least one Ready endpoint. Each entry is "<namespace>:<service>".
# When Helm's --wait returns the Deployment is "available" (1/1 desired)
# but the corresponding Endpoints object can lag the readiness probe by
# 30-120s on a freshly-bootstrapped cluster; until that window closes,
# any kubectl apply that triggers the webhook fails with "no endpoints
# available for service <name>" — exactly the Longhorn race that aborts
# the bootstrap on every fresh install.
wait_for_admission_webhooks() {
  local pairs=(
    "longhorn-system:longhorn-admission-webhook"
    "cnpg-system:cnpg-webhook-service"
  )
  local pair ns svc attempts
  for pair in "${pairs[@]}"; do
    ns="${pair%%:*}"
    svc="${pair##*:}"
    if ! kctl get svc -n "$ns" "$svc" &>/dev/null; then
      # Service not declared on this cluster (e.g. --skip-longhorn or
      # a future install path that doesn't ship CNPG) — silently skip.
      continue
    fi
    log "  waiting for ${ns}/${svc} to have ready endpoints..."
    attempts=0
    while true; do
      if kctl get endpoints -n "$ns" "$svc" \
            -o jsonpath='{.subsets[0].addresses[0].ip}' 2>/dev/null \
            | grep -q '[0-9]'; then
        log "  ${ns}/${svc} is ready."
        break
      fi
      attempts=$((attempts + 1))
      if (( attempts >= 60 )); then
        # 60 × 5s = 5 min — long enough for any fresh-install boot
        # delay on Longhorn / CNPG, short enough to fail loudly if
        # something genuinely went wrong with the webhook deployment.
        error "  ${ns}/${svc} still has no endpoints after 5 min — webhook never became ready, bailing."
      fi
      sleep 5
    done
  done
}

# ─── Roundcube webmail PG database+role provisioning ────────────────────────
#
# Cut 3: create the `roundcube` database + role on the platform
# CNPG cluster. Idempotent — uses DO blocks that skip if the role/db exist.
# Roundcube reads its DB credentials from the `mail-secrets` Secret
# (created by generate_platform_secrets). This function reads the same
# password and runs ALTER ROLE so re-runs converge.
#
# an in-platform-api reconciler
# (`modules/roundcube-db-reconciler/`) takes over runtime convergence —
# it reads the Secret + ALTER ROLEs the live password on a 5-min tick.
# Bootstrap still calls this function for the initial provision so a
# fresh install has working webmail before platform-api comes up.
#
# Skipped when:
#   - mail-secrets does not exist (mail stack not deployed)
#   - platform postgres Cluster is not Ready within 300s
# ── Platform default: archive_timeout on the system-db Cluster ────────
#
# CNPG defaults archive_timeout to 5min. That is an RPO control — it forces a
# WAL segment switch so the archive is never more than one interval behind —
# but a segment is a fixed 16 MB file whether it holds 16 MB or 900 KB, and the
# platform database generates roughly 10 MB of WAL an HOUR. Production measured
# 10.5 MB/h of real WAL against 193.8 MB/h of segments shipped: an 18x
# amplification, about 5% of each segment data and the rest padding. Postgres
# recycles segments by renaming and overwriting them in place, so that padding
# is rewritten twelve times an hour — the worst possible input to block-level
# snapshots. Six retained hourly Longhorn snapshots of a 124 MB database were
# holding 1.8 GiB of chain, nearly all of it WAL rewritten rather than changed.
#
# Applied HERE and not in k8s/base/database.yaml on purpose. That Cluster
# carries `kustomize.toolkit.fluxcd.io/ssa: merge`, so Flux re-asserts every
# field the manifest sets — pinning archive_timeout there silently reverted the
# operator's own UI choice (System Backups -> Postgres -> Archive timeout)
# within one reconcile. Install-time default, operator-owned thereafter.
#
# "Unset" is NOT the test. CNPG's defaulting webhook WRITES its own default
# into spec.postgresql.parameters the moment the Cluster is created, so the
# field is never absent on a live cluster and a presence check would make this
# function dead code — it would skip on the fresh installs it exists for.
# Verified on both clusters: production carried archive_timeout=5min in its
# spec with no manifest ever setting it.
#
# So the condition is "absent, or still CNPG's default" — i.e. nobody has
# chosen. Any other value is an operator decision and is left alone, which
# covers every re-bootstrap of a cluster whose interval was set through the UI.
#
# Known limitation, stated rather than papered over: an operator who
# deliberately selects 5min is indistinguishable at the CR level from one who
# never chose, so a LATER re-bootstrap would move them to 1h. The function logs
# which branch it took.
set_default_archive_timeout() {
  local default_timeout="1h"
  # CNPG's own default. Must track CNPG_DEFAULT_ARCHIVE_TIMEOUT in
  # packages/api-contracts/src/system-wal-archive.ts.
  local cnpg_default="5min"

  if ! kctl get cluster.postgresql.cnpg.io -n platform system-db >/dev/null 2>&1; then
    log "  system-db Cluster not present — skipping archive_timeout default."
    return 0
  fi

  local current
  current=$(kctl get cluster.postgresql.cnpg.io -n platform system-db \
    -o jsonpath='{.spec.postgresql.parameters.archive_timeout}' 2>/dev/null || echo "")

  if [[ -n "$current" && "$current" != "$cnpg_default" ]]; then
    log "  archive_timeout is ${current} — an explicit choice, leaving it alone."
    return 0
  fi

  log "  Setting platform default archive_timeout=${default_timeout} on system-db..."
  if kctl patch cluster.postgresql.cnpg.io -n platform system-db --type=merge \
       -p "{\"spec\":{\"postgresql\":{\"parameters\":{\"archive_timeout\":\"${default_timeout}\"}}}}" \
       >/dev/null 2>&1; then
    log "  archive_timeout=${default_timeout} applied (reload only — no restart)."
  else
    warn "  Could not set archive_timeout — CNPG default (5min) stays in force."
  fi
}

create_roundcube_db() {
  log ""
  log "── Alternative webmail engine (Roundcube) database ──"

  if ! kctl get secret -n mail mail-secrets &>/dev/null 2>&1; then
    log "  mail-secrets not found — skipping (mail stack not deployed)."
    return 0
  fi

  # CNPG cluster was renamed postgres → system-db;
  # prior versions of this function timed out waiting for cluster/postgres,
  # silently returning 0 and leaving Roundcube unable to connect.
  log "  Waiting for platform system-db Cluster (up to 300s)..."
  if ! kctl wait --for=condition=Ready cluster/system-db -n platform --timeout=300s 2>/dev/null; then
    warn "  platform system-db Cluster not Ready after 300s — skipping."
    return 0
  fi

  local rc_db_pw
  rc_db_pw=$(kctl get secret -n mail mail-secrets \
    -o jsonpath='{.data.ROUNDCUBEMAIL_DB_PASSWORD}' 2>/dev/null | base64 -d || echo "")
  if [[ -z "$rc_db_pw" ]]; then
    warn "  ROUNDCUBEMAIL_DB_PASSWORD missing from mail-secrets — skipping."
    return 0
  fi

  local pg_pod
  pg_pod=$(kctl get pod -n platform -l cnpg.io/cluster=system-db,role=primary \
    -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
  if [[ -z "$pg_pod" ]]; then
    warn "  No platform system-db primary pod found — skipping."
    return 0
  fi

  # Idempotent provision: CREATE ROLE only if absent, ALTER ROLE for password
  # convergence, CREATE DATABASE only if absent, GRANT regardless. Wrapped in
  # a DO block so a partial-state cluster doesn't error on any single line.
  log "  Provisioning roundcube role + database via primary pod $pg_pod..."
  local sql
  sql=$(cat <<RCSQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'roundcube') THEN
    CREATE ROLE roundcube LOGIN PASSWORD '${rc_db_pw}';
  ELSE
    ALTER ROLE roundcube WITH LOGIN PASSWORD '${rc_db_pw}';
  END IF;
END
\$\$;
SELECT 'CREATE DATABASE roundcube OWNER roundcube'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'roundcube')\\gexec
GRANT ALL PRIVILEGES ON DATABASE roundcube TO roundcube;
RCSQL
)
  # NOTE: psql heredoc passed via stdin rather than -c so the \\gexec
  # meta-command works (it runs the SELECT result as a new SQL command).
  if echo "$sql" | kctl exec -i -n platform "$pg_pod" -- psql -U postgres -d postgres >/dev/null 2>&1; then
    log "  roundcube DB provisioned (role + database)."
  else
    warn "  roundcube DB provisioning failed — re-run after fixing platform postgres state."
  fi
}

# ─── Database connection isolation (ROADMAP R36) ────────────────────────────
#
# Postgres grants CONNECT on every database to PUBLIC unless it is explicitly
# revoked. Without this, every per-service login role (roundcube, crowdsec, …)
# can authenticate into the `platform` database with its own credentials — not
# a data breach (table privileges are not granted to PUBLIC on PG15+), but the
# per-database isolation the architecture implies does not hold at the
# connection layer.
#
# The backend `db-isolation` converger owns this property and re-applies it
# every 5 minutes. Doing it here too means a fresh install is isolated before
# platform-api ever starts, rather than for the first few minutes of its life.
#
# SOURCE OF TRUTH for these three statements is
# backend/src/modules/db-isolation/sql.ts. CI guard: ci-db-isolation-check.sh
# fails when the two copies drift.
#
# cnpg_metrics_exporter is granted because it connects to EVERY database — the
# pg_extensions collector in cnpg-default-monitoring carries
# target_databases: ['*'] and its query calls current_database(). Revoking
# without that grant breaks metrics collection silently: the pod stays Running
# and only cnpg_collector_last_collection_error moves.
harden_database_connect_acls() {
  log ""
  log "── Database connection isolation ──"

  local pg_pod
  pg_pod=$(kctl get pod -n platform -l cnpg.io/cluster=system-db,role=primary \
    -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
  if [[ -z "$pg_pod" ]]; then
    warn "  No platform system-db primary pod found — skipping (converger will apply)."
    return 0
  fi

  local sql
  sql=$(cat <<'DBISOSQL'
DO $do$
DECLARE
  d record;
  has_exporter boolean := EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cnpg_metrics_exporter'
  );
  has_replica boolean := EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'streaming_replica'
  );
BEGIN
  FOR d IN
    SELECT datname, pg_catalog.pg_get_userbyid(datdba) AS owner
      FROM pg_catalog.pg_database
     WHERE datistemplate = false
       AND datallowconn  = true
  LOOP
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', d.datname, d.owner);
    IF has_exporter THEN
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', d.datname, 'cnpg_metrics_exporter');
    END IF;
    IF has_replica AND d.datname = 'postgres' THEN
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', d.datname, 'streaming_replica');
    END IF;
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', d.datname);
  END LOOP;
END
$do$;
DBISOSQL
)
  if echo "$sql" | kctl exec -i -n platform "$pg_pod" -- \
      psql -U postgres -d postgres -v ON_ERROR_STOP=1 >/dev/null 2>&1; then
    log "  PUBLIC CONNECT revoked; owners, metrics exporter + replication (postgres db) granted."
  else
    warn "  Connection-isolation apply failed — the db-isolation converger retries every 5m."
  fi
}

# ─── Stalwart master-user (impersonation) provisioning ──────────────────────
#
# Cut 3: Stalwart 0.16 master-auth is implemented as an Account
# with the built-in `Admin` role (which includes the `impersonate` permission).
# Roundcube's jwt_auth plugin uses the IMAP `<target>%<master>` syntax with
# the master account's password to authenticate as any mailbox.
#
# Sequence (each step idempotent):
#   1. Ensure a `master.local` Domain exists (synthetic, never sends/receives
#      mail — only hosts the master Account).
#   2. Ensure an Account `master@master.local` exists.
#   3. Set credentials = STALWART_MASTER_PASSWORD from mail-secrets.
#   4. Assign roles = {@type: Admin} (built-in role, includes impersonate).
#
# Source: Stalwart 0.16 UPGRADING guide + Authorization/Roles docs.
# https://stalw.art/docs/auth/authorization/administrator/
#
# Skipped when:
#   - mail-secrets does not exist (mail stack not deployed)
#   - stalwart-mail Deployment is not Ready
provision_stalwart_master_user() {
  log ""
  log "── Stalwart master user (webmail sign-in) ──"

  if ! kctl get secret -n mail mail-secrets &>/dev/null 2>&1; then
    log "  mail-secrets not found — skipping (mail/webmail not deployed)."
    return 0
  fi
  if ! kctl get deployment -n mail stalwart-mail &>/dev/null 2>&1; then
    log "  stalwart-mail Deployment not found — skipping."
    return 0
  fi

  local recovery_pw master_pw
  recovery_pw=$(kctl get secret -n mail stalwart-admin-creds \
    -o jsonpath='{.data.recoveryPassword}' 2>/dev/null | base64 -d || echo "")
  master_pw=$(kctl get secret -n mail mail-secrets \
    -o jsonpath='{.data.STALWART_MASTER_PASSWORD}' 2>/dev/null | base64 -d || echo "")
  if [[ -z "$recovery_pw" || -z "$master_pw" ]]; then
    warn "  recovery or master password missing from Secrets — skipping."
    return 0
  fi

  # Provision via direct JMAP calls (no stalwart-cli download required).
  # Idempotent: queries existing domain/account by name and creates only
  # if missing; credentials + role are always updated so rotations converge.
  local job_name="stalwart-master-provision-$(date +%s)"
  local params_secret="stalwart-master-params-$(date +%s)"
  kctl delete pod -n mail "$job_name" --ignore-not-found --wait=true >/dev/null 2>&1 || true

  # Write MASTER_PW to a Secret so it never appears in pod spec env.
  # Also stamp MASTER_DOMAIN here so the provisioning pod knows which
  # Stalwart Domain to anchor the master Account in.
  #
  # History:
  # changed from the synthetic `master.local` to the
  #               platform base domain (PLATFORM_DOMAIN) because
  #               Stalwart 0.16 hard-blocks the .local TLD on auth.
  # moved to mail.PLATFORM_DOMAIN (same Domain Stalwart
  #               serves mail for; avoided tenant collisions).
  # DECOUPLED — moved to the FIXED sentinel
  #               STALWART_MASTER_DOMAIN ('local.host'). The master is
  #               used ONLY for master-auth impersonation, never mail
  #               routing/DNS, so anchoring it to the mail domain was the
  #               wrong coupling: a mail-domain rename left
  #               master@mail.<oldApex> dangling (the staging mail-backup
  #               AUTHENTICATIONFAILED bug). The sentinel never changes,
  #               is reserved platform-side so no tenant can collide, and
  #               (verified by a local Stalwart v0.16.9 spike) impersonates
  #               mailboxes in ANY Domain. Stale `master` Accounts in ANY
  #               OTHER Domain (master.local, PLATFORM_DOMAIN,
  #               mail.PLATFORM_DOMAIN) are detected + destroyed in the
  #               "STALE_ACCT" branch below — the migration is automatic.
  kctl create secret generic "${params_secret}" \
    --namespace=mail \
    --from-literal=MASTER_PW="${master_pw}" \
    --from-literal=MASTER_DOMAIN="${STALWART_MASTER_DOMAIN}" \
    --dry-run=client -o yaml | kctl apply -n mail -f - >/dev/null

  cat <<EOF | kctl apply -n mail -f - >/dev/null
apiVersion: v1
kind: Pod
metadata:
  name: ${job_name}
  labels:
    app.kubernetes.io/component: stalwart-master-provision
spec:
  restartPolicy: Never
  containers:
  - name: provision
    image: alpine:3.25
    envFrom:
      - secretRef:
          name: stalwart-admin-creds
      - secretRef:
          name: ${params_secret}
    command: ["sh","-c"]
    args:
    - |
      set -e
      # Retry apk add — see configure pod for full reasoning.
      for _try in 1 2 3 4 5 6; do
        if apk add -q --no-cache curl jq >/dev/null 2>&1; then break; fi
        echo "apk add attempt \${_try}/6 failed — retrying in 10s" >&2
        sleep 10
      done
      command -v curl >/dev/null && command -v jq >/dev/null || {
        echo "FATAL: apk add curl jq failed after 6 retries" >&2
        exit 1
      }

      MGMT="http://stalwart-mgmt.mail.svc.cluster.local:8080"
      AUTH="admin:\${recoveryPassword}"
      MASTER_DESC='Hosting Platform master user — DO NOT DELETE. Used by webmail SSO + IMAP/SMTP master-auth proxy. Removing this account breaks webmail sign-in and tenant mailbox proxying.'

      # Wait up to 60s for stalwart-mgmt to be reachable (see comment
      # in configure_stalwart_full — same retry pattern).
      SESSION=""
      for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
        if SESSION=\$(curl -sf -u "\${AUTH}" --max-time 5 "\${MGMT}/jmap/session" 2>/dev/null); then
          echo "stalwart-mgmt reachable after \${i} probe(s)"
          break
        fi
        sleep 2
      done
      if [ -z "\${SESSION}" ]; then
        echo "ERROR: cannot reach \${MGMT}/jmap/session after 60s of retries" >&2
        exit 1
      fi
      ACCT=\$(echo "\${SESSION}" | jq -r \
        '(.primaryAccounts // {}) | to_entries[] | select(.key == "urn:stalwart:jmap") | .value // "d333333"')

      jmap_call() {
        curl -sf -u "\${AUTH}" -X POST "\${MGMT}/jmap/" \
          -H 'Content-Type: application/json' --max-time 30 -d "\$1"
      }

      # Step 1: ensure the master domain exists (PLATFORM_DOMAIN,
      # injected via the params_secret).: was master.local
      # but Stalwart 0.16 hard-rejects auth from .local accounts.
      DOM_RESP=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
        '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
          methodCalls:[["x:Domain/get",{accountId:\$a,ids:null},"c0"]]}')")
      DOMAIN_ID=\$(echo "\$DOM_RESP" | jq -r --arg dn "\$MASTER_DOMAIN" \
        '.methodResponses[0][1].list[] | select(.name == \$dn) | .id' | head -1)
      if [ -z "\$DOMAIN_ID" ]; then
        CREATE_DOM=\$(jmap_call "\$(jq -n --arg a "\$ACCT" --arg dn "\$MASTER_DOMAIN" \
          '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
            methodCalls:[["x:Domain/set",
              {accountId:\$a,create:{"ml":{"name":\$dn}}},
              "c0"]]}')")
        DOMAIN_ID=\$(echo "\$CREATE_DOM" | jq -r \
          '.methodResponses[0][1].created["ml"].id // empty' | head -1)
      fi
      [ -n "\$DOMAIN_ID" ] || { echo "ERROR: no \$MASTER_DOMAIN domain id" >&2; exit 1; }
      echo "domain=\$MASTER_DOMAIN id=\${DOMAIN_ID}"

      # Step 2: ensure master Account exists IN THE TARGET DOMAIN.
      # Upgrade path: older bootstrap runs anchored master in
      # master.local (Stalwart 0.16 rejects .local on auth), then in the
      # apex mail domain. Both are now wrong — the master belongs on the
      # fixed sentinel. If we find a stale master Account in ANY other
      # domain, destroy it so the create below puts a fresh one on the
      # sentinel. We also destroy the leftover master.local Domain
      # (safe — nothing uses it); the apex mail Domain is left intact
      # because Stalwart still serves real mail for it.
      ACCT_RESP=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
        '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
          methodCalls:[["x:Account/get",
            {accountId:\$a,ids:null,properties:["id","name","domainId"]},
            "c0"]]}')")
      ACCOUNT_ID=\$(echo "\$ACCT_RESP" | jq -r --arg d "\$DOMAIN_ID" \
        '.methodResponses[0][1].list[] | select(.name == "master" and .domainId == \$d) | .id' | head -1)
      STALE_ACCT=\$(echo "\$ACCT_RESP" | jq -r --arg d "\$DOMAIN_ID" \
        '.methodResponses[0][1].list[] | select(.name == "master" and .domainId != \$d) | .id' | head -1)
      if [ -n "\$STALE_ACCT" ]; then
        echo "stale master Account \$STALE_ACCT in wrong domain — destroying"
        jmap_call "\$(jq -n --arg a "\$ACCT" --arg id "\$STALE_ACCT" \
          '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
            methodCalls:[["x:Account/set",{accountId:\$a,destroy:[\$id]},"c0"]]}')" >/dev/null
        STALE_DOM=\$(echo "\$DOM_RESP" | jq -r \
          '.methodResponses[0][1].list[] | select(.name == "master.local") | .id' | head -1)
        if [ -n "\$STALE_DOM" ]; then
          echo "destroying stale master.local Domain \$STALE_DOM"
          jmap_call "\$(jq -n --arg a "\$ACCT" --arg id "\$STALE_DOM" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:Domain/set",{accountId:\$a,destroy:[\$id]},"c0"]]}')" >/dev/null
        fi
      fi
      if [ -z "\$ACCOUNT_ID" ]; then
        CREATE_ACCT=\$(jmap_call "\$(jq -n --arg a "\$ACCT" --arg d "\$DOMAIN_ID" --arg desc "\$MASTER_DESC" \
          '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
            methodCalls:[["x:Account/set",
              {accountId:\$a,create:{"ma":{"@type":"User","name":"master","domainId":\$d,"description":\$desc}}},
              "c0"]]}')")
        ACCOUNT_ID=\$(echo "\$CREATE_ACCT" | jq -r \
          '.methodResponses[0][1].created["ma"].id // empty' | head -1)
      fi
      [ -n "\$ACCOUNT_ID" ] || { echo "ERROR: no master account id" >&2; exit 1; }
      echo "account id=\${ACCOUNT_ID}"

      # Step 3: credentials + role + description (always update — idempotent)
      jmap_call "\$(jq -n --arg a "\$ACCT" --arg id "\$ACCOUNT_ID" \
          --arg p "\${MASTER_PW}" --arg desc "\$MASTER_DESC" \
        '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
          methodCalls:[["x:Account/set",
            {accountId:\$a,update:{
              (\$id): {
                "credentials":{"0":{"@type":"Password","secret":\$p}},
                "roles":{"@type":"Admin"},
                "description":\$desc
              }
            }},
            "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'

      echo "provision-ok account=\${ACCOUNT_ID}"
EOF

  # Wait for the pod to complete.
  for _i in $(seq 1 90); do
    local ph
    ph=$(kctl get pod -n mail "$job_name" -o jsonpath='{.status.phase}' 2>/dev/null || echo "")
    if [[ "$ph" == "Succeeded" || "$ph" == "Failed" ]]; then break; fi
    sleep 2
  done

  if [[ "$(kctl get pod -n mail "$job_name" -o jsonpath='{.status.phase}' 2>/dev/null)" == "Succeeded" ]]; then
    log "  Master user provisioned (webmail sign-in ready)."
  else
    warn "  Master-user provision Pod did not complete cleanly. Logs:"
    print_pod_logs "$(capture_pod_logs mail "$job_name" 'stalwart master-user' | tail -20)"
  fi
  kctl delete pod    -n mail "$job_name"       --ignore-not-found >/dev/null 2>&1 || true
  kctl delete secret -n mail "${params_secret}" --ignore-not-found >/dev/null 2>&1 || true
}

# ─── Stalwart 0.16 first-install bootstrap ───────────────────────────────────
#
# Called from main() AFTER apply_platform_manifests so the stalwart-mail
# manifests (Deployment, CNPG Cluster, Job) have been applied by Flux/kubectl
# before we wait for them.
#
# Idempotency:
#   - If stalwart-admin-creds Secret already exists AND Stalwart is in full
#     mode (/jmap/session returns 200), the step is skipped.
#   - If the Secret exists but Stalwart is in bootstrap mode (DB empty or
#     Job failed), the rendered plan is re-applied and the Deployment rolled.
#
# The stalwart-mail overlay MUST be applied (either via the env overlay that
# includes it, or via a separate `kubectl apply -k`) before calling this
# function. For env=production this happens in apply_platform_manifests;
# for local dev use `./scripts/local.sh mail16-up` instead.
# configure_stalwart_full — post-bootstrap JMAP configuration.
#
# Called by bootstrap_stalwart_v016() after the bootstrap Job + Deployment
# restart (or on re-runs when Stalwart is already past bootstrap mode).
# Applies all remaining configuration via direct JMAP calls — no
# stalwart-cli required. Fully idempotent: queries existing objects first
# and skips creates for already-present entries.
#
# Handles: SystemSettings (defaultHostname + actual RocksDB domain ID),
#   Jmap upload limits, DkimSignature, AcmeProvider, AllowedIp,
#   NetworkListeners (http-acme/80, submission/587, imap/143),
#   admin credentials (permanent adminPassword replaces recovery password).
#
# RocksDB domain ID note: unlike PostgreSQL (where IDs were slug strings
# like "example-com"), RocksDB assigns short hashes (e.g., "b"). The
# domain ID can only be discovered post-bootstrap via x:Domain/get — it
# cannot be inferred from the domain name at plan-render time.
configure_stalwart_full() {
  local stalwart_hostname="$1"
  local stalwart_domain="$2"

  log "  Configuring Stalwart via JMAP (SystemSettings, Jmap, DKIM, listeners, admin creds)..."

  local admin_pw
  admin_pw=$(kctl get secret -n mail stalwart-admin-creds \
    -o jsonpath='{.data.adminPassword}' 2>/dev/null | base64 -d || echo "")
  if [[ -z "$admin_pw" ]]; then
    warn "  adminPassword missing from stalwart-admin-creds — re-run generate_platform_secrets"
    return 1
  fi

  # Get or generate Ed25519 DKIM private key. Persisted in stalwart-admin-creds
  # so re-runs don't regenerate (which would invalidate the published DNS TXT).
  local dkim_pem
  dkim_pem=$(kctl get secret -n mail stalwart-admin-creds \
    -o jsonpath='{.data.dkimPrivateKeyPem}' 2>/dev/null | base64 -d || echo "")
  if [[ -z "$dkim_pem" ]]; then
    log "  Generating Ed25519 DKIM key (first run)..."
    dkim_pem=$(openssl genpkey -algorithm ed25519 2>/dev/null)
    local dkim_b64
    dkim_b64=$(printf '%s' "$dkim_pem" | base64 | tr -d '\n')
    kctl patch secret stalwart-admin-creds -n mail --type=json \
      -p "[{\"op\":\"add\",\"path\":\"/data/dkimPrivateKeyPem\",\"value\":\"${dkim_b64}\"}]" \
      2>/dev/null || true
  fi

  # Unique suffix for ephemeral pod + Secret names.
  local suffix
  suffix="${BASHPID:-$$}-$(date +%s)"
  local params_secret="stalwart-cfg-${suffix}"
  local pod_name="stalwart-configure-${suffix}"

  # Write configure-params Secret. adminPassword and recoveryPassword come
  # from stalwart-admin-creds via a second envFrom secretRef in the pod.
  # Cluster CIDRs for the AllowedIp seeding step below — comma-joined and
  # dual-stack-aware, from the same helper the k3s flags use, so the rate-limit
  # exemption follows BOTH families instead of the hardcoded v4 literals it
  # used to carry.
  local stalwart_pod_cidrs stalwart_svc_cidrs
  read -r stalwart_pod_cidrs stalwart_svc_cidrs <<<"$(cluster_cidr_args)"

  kctl create secret generic "${params_secret}" \
    --namespace=mail \
    --from-literal=STALWART_HOSTNAME="${stalwart_hostname}" \
    --from-literal=STALWART_DOMAIN="${stalwart_domain}" \
    --from-literal=PLATFORM_APEX="${PLATFORM_DOMAIN}" \
    --from-literal=STALWART_CONTACT_EMAIL="${STALWART_CONTACT_EMAIL:-}" \
    --from-literal=STALWART_ACME_DIRECTORY="${STALWART_ACME_DIRECTORY:-}" \
    --from-literal=STALWART_DKIM_PEM="${dkim_pem}" \
    --from-literal=CLUSTER_POD_CIDRS="${stalwart_pod_cidrs}" \
    --from-literal=CLUSTER_SVC_CIDRS="${stalwart_svc_cidrs}" \
    --dry-run=client -o yaml | kctl apply -f - >/dev/null

  log "  Spawning configure pod ${pod_name}..."
  cat <<POD_YAML | kctl apply -f - >/dev/null
apiVersion: v1
kind: Pod
metadata:
  name: ${pod_name}
  namespace: mail
  labels:
    app.kubernetes.io/component: stalwart-configure
spec:
  restartPolicy: Never
  containers:
    - name: configure
      image: alpine:3.25
      envFrom:
        - secretRef:
            name: stalwart-admin-creds
        - secretRef:
            name: ${params_secret}
      command: ["sh", "-c"]
      args:
        - |
          set -eu
          # apk add can transiently fail on a fresh-bootstrap cluster
          # ("unable to select packages" — typically CoreDNS not yet
          # ready, or apk index fetch hits a window where the alpine
          # mirror is unreachable). Retry up to 6 times before giving up
          # so a one-off DNS hiccup doesn't strand Stalwart with no
          # listeners on 587/143/80. Caught on testing.example.test
          # fresh-bootstrap.
          for _try in 1 2 3 4 5 6; do
            if apk add -q --no-cache curl jq 2>&1; then break; fi
            echo "apk add attempt \${_try}/6 failed — retrying in 10s" >&2
            sleep 10
          done
          command -v curl >/dev/null && command -v jq >/dev/null || {
            echo "FATAL: apk add curl jq failed after 6 retries" >&2
            exit 1
          }

          MGMT="http://stalwart-mgmt.mail.svc.cluster.local:8080"
          AUTH="admin:\${recoveryPassword}"

          # Wait up to 60s for stalwart-mgmt to be reachable. The
          # configure pod may start before a Stalwart rolling restart
          # finishes (no endpoints yet) or DNS hasn't propagated.
          # Without the retry, a single bad probe fails the entire
          # configure step.
          SESSION=""
          for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
            if SESSION=\$(curl -sf -u "\${AUTH}" --max-time 5 "\${MGMT}/jmap/session" 2>/dev/null); then
              echo "stalwart-mgmt reachable after \${i} probe(s)"
              break
            fi
            sleep 2
          done
          if [ -z "\${SESSION}" ]; then
            echo "ERROR: cannot reach \${MGMT}/jmap/session after 60s of retries" >&2
            exit 1
          fi
          ACCT=\$(echo "\${SESSION}" | jq -r \
            '(.primaryAccounts // {}) | to_entries[] | select(.key == "urn:stalwart:jmap") | .value // "d333333"')
          echo "accountId=\${ACCT}"

          jmap_call() {
            curl -sf -u "\${AUTH}" -X POST "\${MGMT}/jmap/" \
              -H 'Content-Type: application/json' --max-time 30 -d "\$1"
          }

          # 1. Resolve RocksDB domain hash ID (cannot be inferred from name).
          # If the domain is absent (Stalwart auto-seeded without x:Bootstrap/set
          # after a DB wipe), create it first — x:Domain/set works in full mode.
          DOM_RESP=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:Domain/get",{accountId:\$a,ids:null},"c0"]]}')")
          DOMAIN_ID=\$(echo "\$DOM_RESP" | jq -r --arg d "\${STALWART_DOMAIN}" \
            '.methodResponses[0][1].list[] | select(.name == \$d) | .id' 2>/dev/null | head -1)
          if [ -z "\$DOMAIN_ID" ]; then
            echo "Domain \${STALWART_DOMAIN} not found — creating via x:Domain/set..."
            CREATE_KEY=\$(echo "\${STALWART_DOMAIN}" | tr '.' '-')
            jmap_call "\$(jq -n --arg a "\$ACCT" --arg d "\${STALWART_DOMAIN}" --arg k "\${CREATE_KEY}" \
              '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
                methodCalls:[["x:Domain/set",{accountId:\$a,create:{(\$k):{name:\$d}}},"c0"]]}')" | \
              jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
            DOM_RESP=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
              '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
                methodCalls:[["x:Domain/get",{accountId:\$a,ids:null},"c0"]]}')")
            DOMAIN_ID=\$(echo "\$DOM_RESP" | jq -r --arg d "\${STALWART_DOMAIN}" \
              '.methodResponses[0][1].list[] | select(.name == \$d) | .id' 2>/dev/null | head -1)
            [ -n "\$DOMAIN_ID" ] || {
              echo "ERROR: domain create failed — \${DOM_RESP}" >&2; exit 1
            }
          fi
          echo "domain id=\${DOMAIN_ID}"

          # 2. SystemSettings — always update (idempotent)
          jmap_call "\$(jq -n --arg a "\$ACCT" --arg h "\${STALWART_HOSTNAME}" --arg d "\$DOMAIN_ID" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:SystemSettings/set",
                {accountId:\$a,update:{singleton:{defaultHostname:\$h,defaultDomainId:\$d}}},
                "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
          echo "SystemSettings OK"

          # 3. Jmap limits — always update (idempotent)
          jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:Jmap/set",
                {accountId:\$a,update:{singleton:{
                  maxUploadCount:1000000,
                  uploadQuota:10737418240,
                  maxUploadSize:104857600,
                  maxConcurrentUploads:128,
                  maxConcurrentRequests:128,
                  maxMethodCalls:256
                }}},
                "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
          echo "Jmap limits OK"

          # 3a. IMAP limits — always update (idempotent).
          # maxRequestSize raised 50→100 MiB to accommodate large-attachment
          # tenant imports via IMAP APPEND/MULTIAPPEND during migration. The
          # per-literal cap is the constraint clients hit; default 50 MiB
          # blocked single-message bodies above ~37 MB Base64 attachment.
          # maxRequestSize is read at Stalwart startup — the pod recycle
          # at the end of bootstrap_stalwart_v016 is what applies it.
          #
          # maxConcurrent stays at the Stalwart DEFAULT 16. Tenant-bundles
          # capture + backup-restore executors transiently elevate it to 64
          # around active mailbox Jobs (so imap-restore.py --workers 4 can
          # open four concurrent connections per user — the effective
          # per-user cap is ~maxConcurrent/16). The 5-min
          # 'startImapConcurrencyReverter' scheduler in platform-api
          # returns the setting to 16 when no jobs are in-flight, so
          # Stalwart sits at the memory-conservative default during idle
          # periods (per-user buffered-APPEND worst case is
          # maxConcurrent × maxRequestSize). See
          # backend/src/modules/mail-admin/imap-concurrency.ts.
          jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:Imap/set",
                {accountId:\$a,update:{singleton:{
                  maxRequestSize:104857600,
                  maxConcurrent:16
                }}},
                "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
          echo "Imap limits OK"

          # 3b. Email limits — cap single attachment at 30 MiB so a
          # tenant who composes 100 MB of attachments hits a clear
          # boundary instead of triggering the 100 MiB request cap.
          jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:Email/set",
                {accountId:\$a,update:{singleton:{
                  maxAttachmentSize:31457280
                }}},
                "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
          echo "Email limits OK"

          # 3b-bis. Spam-classifier sample retention — 180 d upstream default
          # → 30 d. This is a DISK-RECLAIM setting, not an anti-spam tuning knob.
          #
          # Stalwart blob storage is reference-counted, and every training
          # sample pins its message blob through a 'BlobLink::Temporary{until}'
          # stamped AT INGEST as 'midnight + holdSamplesFor'. Destroying the
          # account does NOT release it (destroy_account_blobs unlinks only
          # Email/FileNode/SieveScript hard links), so at the upstream default a
          # deleted mailbox keeps its bytes on the mail PVC for SIX MONTHS —
          # invisibly, because the quota reads 0 B. Proven on v0.16.16
          # 2 GiB expunged + account destroyed freed nothing until
          # the samples went, then dropped to 11 MB in one compaction.
          #
          # Why 30 d and not lower: 'retrain' rebuilds from a FRESH trainer and
          # aborts with "Not enough samples for training" unless the surviving
          # samples clear minHamSamples/minSpamSamples (100 each). Routine
          # 12-hourly 'train' is unaffected either way — it only reads samples
          # newer than the last run. 30 d clears the retrain floor on any server
          # with real traffic while cutting worst-case dead space 6×.
          #
          # Value is MILLISECONDS: 30 d = 2592000000. Only affects mail ingested
          # AFTER this point ('until' is stamped at ingest); the fast path for
          # deletions is the per-principal sample purge in
          # backend/src/modules/mail-admin/spam-sample-cleanup.ts.
          jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:SpamClassifier/set",
                {accountId:\$a,update:{singleton:{
                  holdSamplesFor:2592000000
                }}},
                "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
          echo "Spam sample retention OK (30d)"

          # 3c. HTTP — enable permissive CORS so cross-origin JMAP
          # clients (Bulwark webmail, third-party JMAP apps) see
          # access-control-allow-* on every response, not just OPTIONS
          # preflights (Stalwart 0.16 default emits CORS only on OPTIONS,
          # which breaks credentialed cross-origin GETs and the
          # /.well-known/jmap → /jmap/session 307 redirect). Wildcard
          # origin is not credentials-safe; the webmail rewriter sidecar
          # converts wildcard to specific-origin echo + Allow-Credentials.
          # See ADR-039 finding #14.
          jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:Http/set",
                {accountId:\$a,update:{singleton:{usePermissiveCors:true}}},
                "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
          echo "Http CORS OK"

          # 4. DkimSignature — create if missing
          EXISTING_DKIM=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:DkimSignature/get",{accountId:\$a,ids:null},"c0"]]}')" | \
            jq -r '.methodResponses[0][1].list[].id // empty' 2>/dev/null | tr '\n' ',')
          if echo ",\${EXISTING_DKIM}," | grep -q ',dkim-default,'; then
            echo "DkimSignature dkim-default already exists — skipping"
          else
            jmap_call "\$(jq -n --arg a "\$ACCT" --arg d "\$DOMAIN_ID" --arg k "\${STALWART_DKIM_PEM}" \
              '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
                methodCalls:[["x:DkimSignature/set",
                  {accountId:\$a,create:{"dkim-default":{
                    "@type":"Dkim1Ed25519Sha256",
                    domainId:\$d,selector:"default",
                    canonicalization:"relaxed/relaxed",
                    headers:{"From":true,"To":true,"Date":true,"Subject":true,"Message-ID":true},
                    privateKey:{"@type":"Text",secret:\$k},
                    report:false,stage:"active",
                    thirdParty:null,thirdPartyHash:null,auid:null,expire:null,
                    memberTenantId:null,nextTransitionAt:null
                  }}},
                  "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
            echo "DkimSignature created"
          fi

          # 5. AcmeProvider — create if missing.
          # Stalwart returns a HASH ID (e.g. 'irb3soetkwaa') for the
          # created entry, NOT the creation key. The creation key
          # ('letsencrypt' below) is only a per-batch reference; the
          # canonical ID is generated by Stalwart and must be read back
          # via x:AcmeProvider/get to use in subsequent Domain.cert
          # management references (see step 5b).
          #
          # Contact email — uses STALWART_CONTACT_EMAIL when set,
          # otherwise derives from the PLATFORM_APEX. LE validates the
          # contact email's domain at account-create time and rejects
          # reserved/non-deliverable TLDs (.test, .invalid, .local).
          # On dev DinD (apex k8s-platform.test) this WILL fail unless
          # the operator supplies STALWART_CONTACT_EMAIL via env.
          # See LE validation: https://datatracker.ietf.org/doc/html/rfc8555#section-7.3
          ACME_CONTACT_EMAIL="\${STALWART_CONTACT_EMAIL:-hostmaster@\${PLATFORM_APEX}}"
          # ACME directory Stalwart orders its mail cert from. Defaults to public
          # Let's Encrypt; overridable for environments whose apex is not publicly
          # resolvable (see --stalwart-acme-directory). Anything but the default
          # also needs that CA in the container's WHOLE /etc/ssl/certs directory.
          ACME_DIRECTORY="\${STALWART_ACME_DIRECTORY:-https://acme-v02.api.letsencrypt.org/directory}"
          ACME_GET_RESP=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:AcmeProvider/get",{accountId:\$a,ids:null,properties:["id"]},"c0"]]}')")
          ACME_PROVIDER_ID=\$(echo "\$ACME_GET_RESP" | \
            jq -r '.methodResponses[0][1].list[0].id // empty' 2>/dev/null)
          if [ -n "\$ACME_PROVIDER_ID" ]; then
            echo "AcmeProvider already exists (id=\${ACME_PROVIDER_ID}) — skipping create"
          else
            ACME_SET_RESP=\$(jmap_call "\$(jq -n --arg a "\$ACCT" --arg c "\${ACME_CONTACT_EMAIL}" --arg d "\${ACME_DIRECTORY}" \
              '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
                methodCalls:[["x:AcmeProvider/set",
                  {accountId:\$a,create:{"letsencrypt":{
                    directory:\$d,
                    challengeType:"Http01",
                    contact:{(\$c): true}
                  }}},
                  "c0"]]}')")
            ACME_FAIL=\$(echo "\$ACME_SET_RESP" | jq -r '.methodResponses[0][1].notCreated.letsencrypt // empty' 2>/dev/null)
            if [ -n "\$ACME_FAIL" ]; then
              # FAIL LOUDLY — do NOT silently skip. The most common cause
              # is LE rejecting the contact email's TLD. Operator must
              # set STALWART_CONTACT_EMAIL to a real deliverable address
              # and re-run bootstrap. See:
              # docs/operations/STALWART_DEPLOYMENT.md (LE contact email).
              echo "ERROR: x:AcmeProvider/set was rejected by Stalwart/LE:" >&2
              echo "  contact email tried: \${ACME_CONTACT_EMAIL}" >&2
              echo "  response: \${ACME_FAIL}" >&2
              echo "  REMEDIATION: set STALWART_CONTACT_EMAIL=<real@email.com> and re-run bootstrap." >&2
              exit 1
            fi
            echo "\$ACME_SET_RESP" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
            # Read back the assigned hash ID — REQUIRED for step 5b.
            ACME_GET_RESP=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
              '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
                methodCalls:[["x:AcmeProvider/get",{accountId:\$a,ids:null,properties:["id"]},"c0"]]}')")
            ACME_PROVIDER_ID=\$(echo "\$ACME_GET_RESP" | \
              jq -r '.methodResponses[0][1].list[0].id // empty' 2>/dev/null)
            if [ -z "\$ACME_PROVIDER_ID" ]; then
              echo "ERROR: AcmeProvider/set succeeded but /get returned no id" >&2
              exit 1
            fi
            echo "AcmeProvider created (id=\${ACME_PROVIDER_ID})"
          fi

          # 5b. Wire Domain.certificateManagement = Automatic with the
          # AcmeProvider HASH ID + EXPLICIT subjectAlternativeNames map
          # pinning the SAN list to exactly {STALWART_HOSTNAME: true}.
          #
          # Why explicit-SAN (and not the empty {} default):
          # Stalwart 0.16 with subjectAlternativeNames={} auto-adds SANs
          # for autoconfig./autodiscover./mta-sts./ua-auto-config.<host>
          # — every one becomes an HTTP-01 challenge LE must validate,
          # and a single 404 fails the whole order. Operationally this
          # also (a) explodes per-tenant ingress (every tenant domain
          # = 4 extra Traefik routes just for mail auto-config) and
          # (b) breaks portability — moving the mail node IP requires
          # re-pointing every subdomain in DNS before the next renewal
          # or the cert silently fails. Mail-client auto-config still
          # works via RFC 6186 SRV records (_imaps._tcp., _submissions._tcp.)
          # which Stalwart publishes in the computed zone file, so the
          # tenant UX (Thunderbird/Apple Mail/iOS auto-config) is
          # preserved without any HTTPS subdomain endpoints.
          jmap_call "\$(jq -n --arg a "\$ACCT" --arg did "\$DOMAIN_ID" --arg pid "\${ACME_PROVIDER_ID}" --arg san "\${STALWART_HOSTNAME}" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:Domain/set",
                {accountId:\$a,update:{(\$did):{
                  certificateManagement:{
                    "@type":"Automatic",
                    acmeProviderId:\$pid,
                    subjectAlternativeNames:{(\$san):true}
                  }
                }}},
                "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
          echo "Domain.certificateManagement = Automatic (acme=\${ACME_PROVIDER_ID}, cert=\${STALWART_DOMAIN})"

          # 5c. Fire x:Task/set create AcmeRenewal — the JMAP-canonical
          # trigger for ACME cert acquisition in Stalwart 0.16.
          #
          # CRITICAL: AcmeRenewal requires 'domainId' (Stalwart 0.16
          # validates with "Required: domainId" otherwise). Phase K
          # live-test on staging surfaced this — the earlier bootstrap
          # commit omitted domainId and the task fail with validation
          # error, never acquiring a cert.
          #
          # NOT stalwart-cli (deprecated in 0.16). NOT x:Bootstrap/set
          # requestTlsCertificate=true (forbidden post-bootstrap). NOT
          # x:Action/set ReloadTlsCertificates (no-op).
          #
          # Idempotent: AcmeRenewal checks whether the cert exists and is
          # near expiry before contacting Let's Encrypt.
          jmap_call "\$(jq -n --arg a "\$ACCT" --arg did "\$DOMAIN_ID" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:Task/set",
                {accountId:\$a,create:{r:{"@type":"AcmeRenewal",domainId:\$did}}},
                "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
          echo "AcmeRenewal task fired (domainId=\${DOMAIN_ID})"

          # 6. AllowedIp — create missing entries
          EXISTING_IPS=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:AllowedIp/get",{accountId:\$a,ids:null},"c0"]]}')" | \
            jq -r '.methodResponses[0][1].list[].id // empty' 2>/dev/null | tr '\n' ',')
          # CLUSTER_POD_CIDRS / CLUSTER_SVC_CIDRS come from the configure-params
          # Secret and are comma-joined on dual-stack ("10.42.0.0/16,fd42:42::/56").
          # These used to be hardcoded v4 literals, so a dual-stack cluster left
          # its IPv6 pod/service ranges subject to Stalwart's connection and
          # login rate-limits. Each family gets its own entry id so the two can
          # be reconciled independently.
          CREATE_IPS='{}'
          add_allowed_ip() { # add_allowed_ip <id-prefix> <cidr-list> <reason>
            for _cidr in \$(echo "\$2" | tr ',' ' '); do
              [ -n "\$_cidr" ] || continue
              case "\$_cidr" in
                *:*) _id="\$1-v6" ;;
                *)   _id="\$1" ;;
              esac
              # NOTE: an \`if\`, not \`grep -q … && continue\` — this pod runs
              # \`set -eu\`, under which a failing && chain aborts the whole
              # configure step (and the "not already present" case is exactly
              # when grep fails, i.e. every fresh install).
              if echo ",\${EXISTING_IPS}," | grep -q ",\${_id},"; then
                continue
              fi
              CREATE_IPS=\$(echo "\$CREATE_IPS" | jq --arg k "\$_id" --arg a "\$_cidr" --arg r "\$3" \
                '.[\$k] = {"address":\$a,"reason":\$r}')
            done
          }
          add_allowed_ip cluster-pod "\${CLUSTER_POD_CIDRS:-10.42.0.0/16}" "k8s pod CIDR (kubelet probes + intra-cluster)"
          add_allowed_ip cluster-svc "\${CLUSTER_SVC_CIDRS:-10.43.0.0/16}" "k8s service CIDR"
          if [ "\$CREATE_IPS" != '{}' ]; then
            jmap_call "\$(jq -n --arg a "\$ACCT" --argjson c "\$CREATE_IPS" \
              '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
                methodCalls:[["x:AllowedIp/set",{accountId:\$a,create:\$c},"c0"]]}')" | \
              jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
            echo "AllowedIp created"
          else
            echo "AllowedIp already present — skipping"
          fi

          # 7. NetworkListeners — create missing
          EXISTING_NL=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:NetworkListener/get",{accountId:\$a,ids:null},"c0"]]}')" | \
            jq -r '.methodResponses[0][1].list[].name // empty' 2>/dev/null | tr '\n' ',')
          echo "Existing listeners: \${EXISTING_NL}"
          CREATE_NL='{}'
          echo ",\${EXISTING_NL}," | grep -q ',http-acme,' || \
            CREATE_NL=\$(echo "\$CREATE_NL" | jq \
              '."http-acme" = {"name":"http-acme","bind":{"[::]:80":true},"protocol":"http","tlsImplicit":false,"useTls":false}')
          echo ",\${EXISTING_NL}," | grep -q ',submission,' || \
            CREATE_NL=\$(echo "\$CREATE_NL" | jq \
              '."submission" = {"name":"submission","bind":{"[::]:587":true},"protocol":"smtp","tlsImplicit":false}')
          echo ",\${EXISTING_NL}," | grep -q ',imap,' || \
            CREATE_NL=\$(echo "\$CREATE_NL" | jq \
              '."imap" = {"name":"imap","bind":{"[::]:143":true},"protocol":"imap","tlsImplicit":false}')
          LISTENERS_CREATED=false
          if [ "\$CREATE_NL" != '{}' ]; then
            jmap_call "\$(jq -n --arg a "\$ACCT" --argjson c "\$CREATE_NL" \
              '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
                methodCalls:[["x:NetworkListener/set",{accountId:\$a,create:\$c},"c0"]]}')" | \
              jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
            echo "NetworkListeners created"
            LISTENERS_CREATED=true
          else
            echo "All listeners already present — skipping"
          fi

          # 8. Admin credentials — update the admin JMAP account created by
          # x:Bootstrap/set. After a normal bootstrap, the admin account IS a
          # JMAP principal and appears in x:Account/get. After a DB-wipe + auto-
          # seed (no x:Bootstrap/set), only the built-in superuser exists and
          # x:Account/get returns empty — in that case, skip gracefully (the
          # built-in superuser password is the recoveryPassword from the Secret
          # and cannot be changed via JMAP x:Account/set).
          ACCT_RESP=\$(jmap_call "\$(jq -n --arg a "\$ACCT" \
            '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
              methodCalls:[["x:Account/get",{accountId:\$a,ids:null},"c0"]]}')")
          ADMIN_ID=\$(echo "\$ACCT_RESP" | jq -r \
            '.methodResponses[0][1].list[] | select(.name == "admin") | .id' 2>/dev/null | head -1)
          if [ -z "\$ADMIN_ID" ]; then
            ADMIN_ID=\$(echo "\$ACCT_RESP" | jq -r \
              '.methodResponses[0][1].list[] | select(.roles != null) |
               select(.roles["@type"] == "Superuser" or .roles["@type"] == "Admin") | .id' \
              2>/dev/null | head -1)
          fi
          if [ -z "\$ADMIN_ID" ]; then
            echo "No JMAP admin account found (built-in superuser only) — skipping credential update."
            echo "Admin authenticates via recoveryPassword from stalwart-admin-creds."
          else
            echo "admin account id=\${ADMIN_ID}"
            jmap_call "\$(jq -n --arg a "\$ACCT" --arg id "\$ADMIN_ID" --arg p "\${adminPassword}" \
              '{using:["urn:ietf:params:jmap:core","urn:stalwart:jmap"],
                methodCalls:[["x:Account/set",
                  {accountId:\$a,update:{
                    (\$id): {"credentials":{"0":{"@type":"Password","secret":\$p,"allowedIps":{},"expiresAt":null}}}
                  }},
                  "c0"]]}')" | jq -r '.methodResponses[0] | "\(.[0]): \(.[1] | keys[0])"'
            echo "Admin credentials OK"
          fi

          echo ""
          echo "configure-ok listeners_created=\${LISTENERS_CREATED}"

          # 5d. ADVISORY: poll whether the first mail TLS cert actually
          # issued, so a fresh bootstrap deterministically observes the
          # outcome (and warns loudly) instead of silently moving on.
          #
          # THIS RUNS LAST, AFTER the configure-ok marker, and that placement is
          # load-bearing. It used to sit between step 5c and step 6, where its
          # ~80s budget pushed the pod past the outer "kctl wait --timeout"; the
          # pod was then DELETED mid-poll, so steps 6-8 (AllowedIp, listeners,
          # admin credentials) never ran and the marker never printed. A block
          # documented "ADVISORY / NON-FATAL" was silently skipping real
          # configuration and reporting the whole configure step as failed on a
          # cluster that was fine — observed on the DEV box. Anything
          # whose failure is tolerable must come after everything whose failure
          # is not.
          #
          # NON-FATAL: the configure pod runs under "set -eu" (line ~5590),
          # so every probe command below is guarded with "|| true" and the
          # loop NEVER exits -- a failed/timed-out probe must not strand the
          # rest of the configure step (AllowedIp, listeners, admin creds
          # still need to run).
          #
          # Probe approach (Option 2, adapted to run in-pod): install openssl
          # via the same apk path already proven above, then openssl s_client
          # to the Stalwart pod's implicit-TLS submissions port (465) over the
          # IN-CLUSTER Service DNS and assert the served leaf issuer is NOT the
          # startup rcgen self-signed cert.
          #
          # Why this and not JMAP (Option 1): jmap_call (defined above) only
          # reaches Stalwart's config surface (x:SystemSettings/get,
          # x:Domain/get certificateManagement) -- nowhere in this repo does
          # JMAP expose the SERVED runtime certificate, so it cannot tell a
          # real CA-issued cert from the rcgen self-signed one. The served-leaf
          # issuer check is the only "cert really issued" signal the codebase
          # trusts (cf. scripts/integration-staging.sh scenario_mail_tls and
          # scripts/integration-stalwart-mail-ha.sh). It stays INSIDE the
          # cluster (stalwart-mail.mail.svc.cluster.local) -- we deliberately
          # do NOT probe the node's own public IP:465, which fails on cloud
          # hairpin NAT. kubectl is unavailable in this pod, so Option 2's
          # one-shot "kubectl run" cannot apply here; an in-pod openssl probe
          # is the in-pod-feasible equivalent.
          # Poll budget is deliberately SHORT (4x20s ~= 80s): it adds to EVERY
          # fresh install, and mail DNS is frequently wired AFTER bootstrap. 80s
          # catches the common fast-issue case (DNS already correct); the
          # platform-api stalwart-domain reconciler's 30-min tick is the durable
          # backstop for the slow-DNS case. Being last, an outer-wait timeout
          # during this poll now costs only the observation, not the config.
          apk add -q --no-cache openssl 2>/dev/null || true
          CERT_PROBE_HOST="stalwart-mail.mail.svc.cluster.local"
          CERT_OK=""
          echo "Polling for first mail TLS cert on \${CERT_PROBE_HOST}:465 (up to 4x20s ~= 80s; advisory, non-fatal)..."
          for _cert_try in 1 2 3 4; do
            CERT_ISSUER=\$( (echo | openssl s_client -connect "\${CERT_PROBE_HOST}:465" \
              -servername "\${STALWART_HOSTNAME}" 2>/dev/null \
              | openssl x509 -noout -issuer 2>/dev/null) || true )
            case "\${CERT_ISSUER}" in
              "")
                echo "  cert poll \${_cert_try}/4: no TLS issuer readable yet on :465" ;;
              *[Ss]talwart*|*[Ss]elf?[Ss]igned*|*rcgen*|*localhost*)
                echo "  cert poll \${_cert_try}/4: still serving startup self-signed cert (\${CERT_ISSUER})" ;;
              *)
                echo "Mail TLS cert ISSUED for \${STALWART_HOSTNAME}: \${CERT_ISSUER}"
                CERT_OK=yes
                break ;;
            esac
            if [ "\${_cert_try}" -lt 4 ]; then sleep 20 || true; fi
          done
          if [ -z "\${CERT_OK}" ]; then
            echo "WARN: mail TLS cert for \${STALWART_HOSTNAME} not yet issued (~80s elapsed)." >&2
            echo "WARN:   Most common cause: DNS for \${STALWART_HOSTNAME} has not propagated yet," >&2
            echo "WARN:   so Let's Encrypt cannot reach this host to validate the ACME challenge." >&2
            echo "WARN:   This is EXPECTED if you set mail DNS after bootstrap. Stalwart + the" >&2
            echo "WARN:   platform-api stalwart-domain reconciler keep retrying automatically." >&2
            echo "WARN:   Verify later with:  scripts/integration-staging.sh mail_tls" >&2
          fi

POD_YAML

  # 300s, not 180s: the pod's own budget is ~22s of mgmt-reachability probing +
  # the JMAP calls + an ~80s advisory cert poll, which 180s did not cover. The
  # configure work itself is ordered ahead of the advisory poll now, so a
  # timeout here no longer loses configuration — but the extra headroom keeps
  # the common case from reporting a failure it does not have.
  local configure_wait="${STALWART_CONFIGURE_WAIT:-300s}"
  if ! kctl wait --for=jsonpath='{.status.phase}'=Succeeded \
       -n mail "pod/${pod_name}" --timeout="${configure_wait}" 2>/dev/null; then
    warn "  configure pod did not Succeed within ${configure_wait}."
    # Captured (and transcript-recorded) once, then reused for the marker checks
    # below — three separate `kubectl logs` calls used to answer three questions
    # about the same output, and recorded none of them.
    local timeout_logs; timeout_logs="$(capture_pod_logs mail "${pod_name}" 'stalwart configure')"
    print_pod_logs "$(tail -40 <<<"$timeout_logs")" '      '
    # A timeout is NOT automatically a configuration failure: everything that
    # matters prints `configure-ok` before the advisory cert poll begins. If the
    # marker is there, the config landed and only the observation was cut off.
    if grep -q '^configure-ok ' <<<"$timeout_logs"; then
      warn "  ...but configure-ok was reached — configuration is COMPLETE; only the"
      warn "     advisory mail-TLS cert poll was cut off. Treating as success."
      local late_marker
      late_marker=$(grep -m1 '^configure-ok ' <<<"$timeout_logs" || true)
      kctl delete pod    -n mail "${pod_name}"    --grace-period=10 --wait=false 2>/dev/null || true
      kctl delete secret -n mail "${params_secret}" --wait=false 2>/dev/null || true
      if echo "$late_marker" | grep -q 'listeners_created=true'; then
        log "  Rolling Stalwart Deployment so new listeners bind..."
        kctl -n mail delete pod -l app=stalwart-mail --wait=false >/dev/null 2>&1 || true
      fi
      return 0
    fi
    kctl delete pod    -n mail "${pod_name}"    --grace-period=10 --wait=false 2>/dev/null || true
    kctl delete secret -n mail "${params_secret}" --wait=false 2>/dev/null || true
    return 1
  fi

  # Match the marker ANYWHERE in the log, not just on the last line: the
  # advisory cert poll prints after it, so `tail -1` would miss it entirely.
  local last_line configure_logs
  configure_logs="$(capture_pod_logs mail "${pod_name}" 'stalwart configure')"
  last_line=$(grep -m1 '^configure-ok ' <<<"$configure_logs" || true)
  print_pod_logs "$configure_logs"
  kctl delete pod    -n mail "${pod_name}"    --grace-period=10 --wait=false 2>/dev/null || true
  kctl delete secret -n mail "${params_secret}" --wait=false 2>/dev/null || true

  # Roll Deployment if new listeners were created (re-bind sockets at process start).
  #
  # Pod DELETE, not `rollout restart`. This Deployment is Flux-managed: a restart
  # stamps kubectl.kubernetes.io/restartedAt on the pod template, which Flux sees
  # as drift from git and reverts — scaling the new ReplicaSet back to 0. Deleting
  # the pod lets the existing ReplicaSet recreate it from the unchanged template,
  # which is the repo-wide rule for restarting anything on a Flux cluster.
  if echo "$last_line" | grep -q 'listeners_created=true'; then
    log "  Rolling Stalwart Deployment so new listeners bind..."
    kctl -n mail delete pod -l app=stalwart-mail --wait=false >/dev/null 2>&1 || true
    kctl rollout status -n mail deploy/stalwart-mail --timeout=180s || \
      warn "  Stalwart did not become Ready in 180s — verify manually."
  fi

  # ACME order goes LAST, after the roll. See fire_stalwart_acme_renewal.
  fire_stalwart_acme_renewal "$stalwart_hostname" || true

  log "  Stalwart full configuration complete."
}

# Order the mail TLS certificate — AFTER the listener roll above.
#
# THE BUG THIS FIXES(found on a live fresh install): the configure
# pod fires the AcmeRenewal task as its step 5c, and that pod runs BEFORE the
# Deployment roll that binds the newly-created listeners. `http-acme` on :80 is
# one of those listeners — it is what answers Let's Encrypt's HTTP-01 challenge
# through Traefik → stalwart-mail-acme. So the order was placed against a
# listener that was configured but not yet bound: LE could not validate, the
# order failed, and Stalwart does not retry until `renewBefore` (R23) — of a
# certificate that does not exist.
#
# The install then looked completely clean while Stalwart served its built-in
# `CN=rcgen self signed cert` (SAN: localhost) on 25/465/993 forever. Proven by
# re-firing the identical task by hand after the roll on the affected node: the
# cert was issued within seconds, with no config change of any kind.
#
# This is a pure ORDERING fix. Cert strategy is untouched — same Stalwart
# http-acme listener, same Traefik → stalwart-mail-acme:80 path, same JMAP
# AcmeRenewal task, same LE directory (ADR / AGENTS.md: mail cert strategy is
# not to be changed).
fire_stalwart_acme_renewal() {
  local hostname="$1"
  local pod="acme-renew-$$-${RANDOM}"

  log "  Ordering mail TLS certificate for ${hostname} (ACME, post-listener-bind)..."
  # Same spawn shape as the configure pod. Note every `$` that must survive to
  # the CONTAINER is escaped (\$) — this heredoc is unquoted so bootstrap's own
  # ${hostname} interpolates while the container's shell vars do not.
  if ! cat <<ACME_POD | kctl apply -f - >/dev/null 2>&1
apiVersion: v1
kind: Pod
metadata:
  name: ${pod}
  namespace: mail
  labels:
    app.kubernetes.io/component: stalwart-acme
spec:
  restartPolicy: Never
  containers:
    - name: acme
      image: alpine:3.25
      envFrom:
        - secretRef:
            name: stalwart-admin-creds
      command: ["sh", "-c"]
      args:
        - |
          set -u
          apk add -q --no-cache curl jq >/dev/null 2>&1 || { echo "acme: apk add failed"; exit 1; }
          M=http://stalwart-mgmt.mail.svc.cluster.local:8080
          AUTH="admin:\${recoveryPassword}"
          A=\$(curl -s -u "\$AUTH" "\$M/jmap/session" | jq -r '.primaryAccounts[]?' | head -1)
          [ -n "\$A" ] || { echo "acme: could not resolve accountId from /jmap/session"; exit 1; }
          D=\$(curl -s -u "\$AUTH" -H 'Content-Type: application/json' -X POST "\$M/jmap" \
                -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:Domain/get\",{\"accountId\":\"\$A\",\"ids\":null},\"c0\"]]}" \
              | jq -r '.methodResponses[0][1].list[]? | select(.certificateManagement."@type"=="Automatic") | .id' | head -1)
          [ -n "\$D" ] || { echo "acme: no domain has certificateManagement=Automatic — nothing to order"; exit 0; }
          curl -s -u "\$AUTH" -H 'Content-Type: application/json' -X POST "\$M/jmap" \
            -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:Task/set\",{\"accountId\":\"\$A\",\"create\":{\"r\":{\"@type\":\"AcmeRenewal\",\"domainId\":\"\$D\"}}},\"c0\"]]}" \
            | jq -c '.methodResponses[0][1]'
          echo "acme: AcmeRenewal fired (domainId=\$D)"
ACME_POD
  then
    warn "  could not spawn the ACME renewal pod — order the cert manually (docs/operations/STALWART_DEPLOYMENT.md)."
    return 1
  fi

  kctl wait --for=jsonpath='{.status.phase}'=Succeeded -n mail "pod/${pod}" --timeout=120s >/dev/null 2>&1 || true
  print_pod_logs "$(capture_pod_logs mail "$pod" 'stalwart acme-renewal')"
  kctl delete pod -n mail "$pod" --grace-period=5 --wait=false >/dev/null 2>&1 || true

  # VERIFY, don't assume. The whole failure mode was an order that silently did
  # not happen, so bootstrap asserts the served certificate actually carries the
  # mail hostname rather than trusting that firing the task was enough.
  local i sans=""
  for i in 1 2 3 4 5 6 7 8 9 10; do
    sans=$(kctl exec -n mail deploy/stalwart-mail -c stalwart -- sh -c \
      "echo | openssl s_client -connect 127.0.0.1:465 2>/dev/null | openssl x509 -noout -ext subjectAltName 2>/dev/null" 2>/dev/null || echo "")
    if printf '%s' "$sans" | grep -q "DNS:${hostname}"; then
      log "  Mail TLS certificate issued — SAN contains ${hostname}."
      return 0
    fi
    sleep 6
  done
  warn "  Mail TLS certificate NOT issued yet — Stalwart is still serving its self-signed cert (SAN: localhost)."
  warn "    Mail clients will see a certificate error on 465/993/587."
  warn "    Check: kubectl logs -n mail deploy/stalwart-mail -c stalwart | grep -i acme"
  warn "    The HTTP-01 path must be reachable from the internet:"
  warn "      curl -sI http://${hostname}/.well-known/acme-challenge/probe   (expect 404 from Stalwart, not a timeout)"
  return 1
}

# Print why the Stalwart admin probe failed, instead of telling the operator to
# "inspect pod state manually" and leaving them at a dead end (: an
# operator hit 000×100 with nothing further to go on).
#
# $1 = the HTTP code the probe saw. 000 is the interesting one: it means the
# admin-panel pod could not CONNECT to stalwart-mgmt at all, which is a
# different failure from an unexpected auth response and almost always means
# the mail pod is not Running — most often an unbound PVC, which on a fresh
# install points straight back at storage (a Longhorn install that failed or
# was skipped leaves no default StorageClass).
stalwart_probe_diagnostics() {
  local code="${1:-000}"
  if [[ "$code" == "000" ]]; then
    warn "  000 means the probe could not CONNECT to stalwart-mgmt.mail.svc:8080 —"
    warn "  the mail pod is almost certainly not Running (not an auth problem)."
  fi
  warn "  Collecting state (this is diagnostic output, the install has already stopped):"
  {
    echo "--- pods in mail namespace ---"
    kctl get pods -n mail -o wide 2>&1 | head -20
    echo "--- PersistentVolumeClaims in mail namespace ---"
    kctl get pvc -n mail 2>&1 | head -20
    echo "--- StorageClasses (a fresh install needs a default one) ---"
    kctl get storageclass 2>&1 | head -10
    echo "--- endpoints behind stalwart-mgmt (empty = no ready pod) ---"
    kctl get endpoints -n mail stalwart-mgmt 2>&1 | head -5
    echo "--- last events in mail namespace ---"
    kctl get events -n mail --sort-by=.lastTimestamp 2>&1 | tail -15
  } 2>&1 | sed 's/^/    /' >&2
  warn "  Most common causes, in order:"
  warn "    1. PVC Pending      → no default StorageClass (did the Longhorn step fail or get skipped?)"
  warn "    2. Pod Pending      → insufficient CPU/memory on the node"
  warn "    3. ImagePullBackOff → registry unreachable or rate-limited"
  warn "  Bootstrap is idempotent: fix the cause, then re-run the same command."
}

bootstrap_stalwart_v016() {
  log ""
  log "── Stalwart 0.16 bootstrap ──"

  # Guard: only run when the stalwart-mail overlay was actually applied
  # (Deployment exists). If the operator is not deploying mail, skip.
  if ! kctl get deployment -n mail stalwart-mail &>/dev/null 2>&1; then
    log "  stalwart-mail Deployment not found — skipping (mail not deployed)."
    return 0
  fi

  # Phase 1 (RocksDB migration): mail-pg CNPG cluster wait removed.
  # Stalwart now uses embedded RocksDB — no CNPG dependency at startup.

  # ── Step 2: Wait for Stalwart pod to start ────────────────────────────
  log "  Waiting for stalwart-mail rollout (up to 300s)..."
  if ! kctl rollout status -n mail deploy/stalwart-mail --timeout=300s 2>/dev/null; then
    warn "  stalwart-mail rollout did not complete — bootstrap may fail."
  fi

  # ── Step 3: Detect bootstrap state via dual auth probe ───────────────
  # Three-state detection (all via the JMAP mgmt Service ClusterIP):
  #   adminPassword 200  → fully configured (both Job + configure ran)
  #   recoveryPassword 200, adminPassword 401 → Job ran but configure pending
  #   both 401           → fresh empty DB, need full bootstrap
  # Any other code (5xx, 000) → indeterminate, refuse to proceed.
  local stalwart_admin_pw stalwart_recovery_pw
  stalwart_admin_pw=$(kctl get secret -n mail stalwart-admin-creds \
    -o jsonpath='{.data.adminPassword}' 2>/dev/null | base64 -d || echo "")
  stalwart_recovery_pw=$(kctl get secret -n mail stalwart-admin-creds \
    -o jsonpath='{.data.recoveryPassword}' 2>/dev/null | base64 -d || echo "")
  if [[ -z "$stalwart_admin_pw" || -z "$stalwart_recovery_pw" ]]; then
    warn "  stalwart-admin-creds missing adminPassword or recoveryPassword."
    warn "  Re-run generate_platform_secrets first."
    return 0
  fi

  local stalwart_hostname="mail.${PLATFORM_DOMAIN}"
  # Stalwart Domain = mail HOSTNAME (not apex). Pre-
  # bootstrap used the platform apex as the Domain name and added the
  # mail-hostname as a SAN — this polluted Stalwart with an "email
  # domain" entry for the platform apex (where nobody actually receives
  # mail, except optionally _system@<apex> for SYSTEM tenant). With the
  # new pattern, the Stalwart Domain that anchors the platform mail
  # cert IS the mail hostname itself; the cert covers Domain.name
  # directly with no SAN-prefix tricks. Operator can still add the
  # platform apex as a separate Stalwart Domain via the Email Domains
  # UI if they want SYSTEM-tenant mailboxes there.
  local stalwart_domain="${stalwart_hostname}"

  # Use the JMAP mgmt Service (always reachable from within cluster).
  local mgmt_url="http://stalwart-mgmt.mail.svc.cluster.local:8080"
  # The probe runs curl from an admin-panel pod (the api image ships no curl).
  # Resolve it on EVERY attempt, Running and not terminating: picked once, the
  # name went stale when admin-panel rolled inside the probe window (a second
  # ReplicaSet a minute after the first), and every `kctl exec` into the gone
  # pod read as 000 for the full 10 minutes → "refusing to bootstrap" on a
  # healthy Stalwart (seen on a VM upgrade-baseline install).
  _stalwart_probe_pod() {
    kctl get pod -n platform -l app=admin-panel --field-selector=status.phase=Running \
      -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.metadata.deletionTimestamp}{"\n"}{end}' 2>/dev/null \
      | awk 'NF == 1 { print $1; exit }'
  }
  local probe_pod
  probe_pod=$(_stalwart_probe_pod || true)
  if [[ -z "$probe_pod" ]]; then
    warn "  No admin-panel pod found — cannot probe Stalwart auth state."
    return 0
  fi

  local admin_code recovery_code probe_attempt
  # Retry the admin probe on a transient 000 (connection failure). Stalwart can
  # be momentarily unreachable here even after its Deployment reports ready: the
  # mail pod reschedules across the host-port rolling-update gap, or its admin
  # listener comes up a few seconds late. A single 000 previously fell through to
  # the `*)` case below and made bootstrap "refuse to bootstrap" + exit 1
  # (observed on the ADR-053 staging rebuild, — a bootstrap re-run
  # then succeeded once Stalwart settled). Up to 50×6s = 5 min before giving up:
  # writing the stalwart-webadmin secret triggers a SECOND (Reloader) roll AFTER
  # the rollout-status wait above, and on constrained/slow hardware that roll can
  # outlast a 60s window (the mail pod is a heavy singleton with a host-port gap).
  # Healthy nodes still return on attempt 1, so this only costs time on a real roll.
  # 100×6s = 10 min: on constrained VMs the secret write can trigger TWO back-to-back
  # Reloader rolls of the heavy mail singleton, and 2 rolls + settle outlast 5 min — the
  # admin-creds Secret is already valid, the live endpoint is just mid-roll. (VM tier
  # stalwart-mail restarted 2× and only stabilised after ~6 min; 50×6s gave up
  # too early → 000 → "refusing to bootstrap".)
  # NB curl prints the http_code (000 on a failed connection) AND can EXIT non-zero (28 on
  # --max-time). The old `$(... || echo "000")` APPENDED a second "000" on that non-zero exit
  # → admin_code="000\n000", so the `!= 000` guard saw a non-000 value and BROKE on attempt 1,
  # never riding out the Reloader roll(VM tier: probe reported "000000"). Use
  # assign-then-|| (replaces, not appends) and normalise to the last 3 digits.
  for probe_attempt in $(seq 1 100); do
    probe_pod=$(_stalwart_probe_pod || true)
    [[ -z "$probe_pod" ]] && probe_pod="admin-panel-pod-pending"   # exec fails → 000 → retry
    admin_code=$(kctl exec -n platform "$probe_pod" -- \
      curl -s -o /dev/null -w '%{http_code}' \
      -u "admin:${stalwart_admin_pw}" --max-time 5 \
      "${mgmt_url}/jmap/session" 2>/dev/null) || admin_code="000"
    admin_code="$(printf '%s' "$admin_code" | tr -dc '0-9' | tail -c 3)"; admin_code="${admin_code:-000}"
    [[ "$admin_code" != "000" ]] && break
    log "  Stalwart admin endpoint not reachable yet (000, attempt ${probe_attempt}/100) — retrying in 6s..."
    sleep 6
  done
  recovery_code=$(kctl exec -n platform "$probe_pod" -- \
    curl -s -o /dev/null -w '%{http_code}' \
    -u "admin:${stalwart_recovery_pw}" --max-time 5 \
    "${mgmt_url}/jmap/session" 2>/dev/null) || recovery_code="000"
  recovery_code="$(printf '%s' "$recovery_code" | tr -dc '0-9' | tail -c 3)"; recovery_code="${recovery_code:-000}"

  log "  Auth probe: adminPassword=${admin_code} recoveryPassword=${recovery_code}"

  case "$admin_code" in
    200)
      # adminPassword 200 means Stalwart's own DB-stored admin row is
      # set, but that can be true even when configure_stalwart_full
      # never ran — Stalwart auto-bootstraps adminPassword from
      # STALWART_RECOVERY_ADMIN env on first start. The listeners
      # for ports 587 (submission), 143 (imap), and 80 (http-acme)
      # are ONLY created by configure_stalwart_full's JMAP calls.
      # So a 200 is necessary but not sufficient evidence — also
      # probe for the submission listener before declaring done.
      #
      # Resolve the real accountId from /jmap/session first. Hardcoding
      # "a" was rejected in past Stalwart releases (see memory
      # project_stalwart_jmap_schema_gotchas.md) and would cause a
      # false "listener missing" → unnecessary re-run of configure on
      # every bootstrap re-invocation.
      local session_json acct listener_resp
      session_json=$(kctl exec -n platform "$probe_pod" -- \
        curl -sf -u "admin:${stalwart_admin_pw}" --max-time 5 \
        "${mgmt_url}/jmap/session" 2>/dev/null || echo "")
      acct=$(printf '%s' "$session_json" \
        | python3 -c 'import sys,json
try:
  d=json.load(sys.stdin)
  pa=d.get("primaryAccounts",{})
  print(pa.get("urn:stalwart:jmap","") or next(iter(pa.values()),""))
except Exception:
  pass' 2>/dev/null)
      if [[ -z "$acct" ]]; then
        warn "  could not resolve accountId from /jmap/session — running configure_stalwart_full() defensively."
        configure_stalwart_full "$stalwart_hostname" "$stalwart_domain" || \
          warn "  configure_stalwart_full returned non-zero — check logs above."
        return 0
      fi
      listener_resp=$(kctl exec -n platform "$probe_pod" -- \
        curl -s -u "admin:${stalwart_admin_pw}" \
        -X POST "${mgmt_url}/jmap/" \
        -H 'Content-Type: application/json' \
        --max-time 10 \
        -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:NetworkListener/get\",{\"accountId\":\"${acct}\",\"ids\":null},\"c0\"]]}" \
        2>/dev/null || echo "")
      if echo "$listener_resp" | grep -q '"name":"submission"' && \
         echo "$listener_resp" | grep -q '"name":"imap"'; then
        log "  Stalwart fully configured (adminPassword + submission/imap listeners present) — skipping bootstrap."
        return 0
      else
        log "  adminPassword set but submission/imap listeners missing — running configure_stalwart_full()."
        configure_stalwart_full "$stalwart_hostname" "$stalwart_domain" || \
          warn "  configure_stalwart_full returned non-zero — check logs above."
        return 0
      fi
      ;;
    401)
      case "$recovery_code" in
        200)
          log "  Bootstrap Job ran but full configuration pending — running configure_stalwart_full()."
          configure_stalwart_full "$stalwart_hostname" "$stalwart_domain" || \
            warn "  configure_stalwart_full returned non-zero — check logs above."
          return 0
          ;;
        401)
          log "  Fresh DB — proceeding with bootstrap Job."
          ;;
        *)
          warn "  recoveryPassword probe returned unexpected ${recovery_code} — refusing to bootstrap."
          stalwart_probe_diagnostics "$recovery_code"
          return 1
          ;;
      esac
      ;;
    *)
      warn "  adminPassword probe returned unexpected ${admin_code} — refusing to bootstrap."
      stalwart_probe_diagnostics "$admin_code"
      return 1
      ;;
  esac

  # ── Step 4: stalwart-admin-creds already present (generate_platform_secrets) ──

  # ── Step 5: Render bootstrap plan and write to stalwart-bootstrap-plan Secret ──
  # Bootstrap plan is now a simple JSON object with only hostname + domain.
  # All other config (SystemSettings, Jmap, DKIM, listeners, admin creds)
  # is applied post-restart by configure_stalwart_full() via JMAP.
  log "  Rendering bootstrap plan..."
  local plan_rendered
  plan_rendered=$(STALWART_HOSTNAME="$stalwart_hostname" \
    STALWART_DOMAIN="$stalwart_domain" \
    envsubst < <(kctl get configmap -n mail stalwart-bootstrap-plan \
      -o jsonpath='{.data.bootstrap-plan\.json}' 2>/dev/null))

  if [[ -z "$plan_rendered" ]]; then
    warn "  Failed to read stalwart-bootstrap-plan ConfigMap — ensure mail overlay is applied."
    return 0
  fi

  kctl create secret generic stalwart-bootstrap-plan \
    --namespace=mail \
    --from-literal=plan.json="$plan_rendered" \
    --dry-run=client -o yaml | kctl apply -f -
  log "  stalwart-bootstrap-plan Secret written."

  # ── Step 6: Unsuspend bootstrap Job and wait ─────────────────────────
  log "  Unsuspending stalwart-bootstrap Job..."
  kctl patch job stalwart-bootstrap -n mail \
    -p '{"spec":{"suspend":false}}' 2>/dev/null || {
    warn "  Failed to unsuspend bootstrap Job — it may not exist yet (Flux still reconciling)."
    warn "  Re-run bootstrap.sh or manually patch: kubectl patch job stalwart-bootstrap -n mail -p '{\"spec\":{\"suspend\":false}}'"
    return 0
  }

  log "  Waiting for bootstrap Job to complete (up to 300s)..."
  if ! kctl wait --for=condition=complete job/stalwart-bootstrap \
      -n mail --timeout=300s 2>/dev/null; then
    warn "  Bootstrap Job did not complete in 300s."
    warn "  Check logs: kubectl logs -n mail -l app.kubernetes.io/component=mail-bootstrap"
    return 0
  fi
  log "  Bootstrap Job completed."

  # ── Step 7: Restart Deployment to exit bootstrap mode ────────────────
  # Pod DELETE, not `rollout restart` — same reason as the listener roll in
  # configure_stalwart_full: stalwart-mail is Flux-managed, and the restart
  # annotation reads as git drift, so Flux scales the new ReplicaSet back to 0.
  log "  Rolling Stalwart Deployment to exit bootstrap mode..."
  kctl -n mail delete pod -l app=stalwart-mail --wait=false >/dev/null 2>&1 || true
  kctl rollout status -n mail deploy/stalwart-mail --timeout=180s || true

  # ── Step 8: Full JMAP configuration ──────────────────────────────────
  log "  Running post-bootstrap JMAP configuration..."
  configure_stalwart_full "$stalwart_hostname" "$stalwart_domain" || \
    warn "  configure_stalwart_full returned non-zero — check logs above."

  # ── Step 9: Verify full mode ──────────────────────────────────────────
  log "  Verifying Stalwart 0.16 full mode..."
  local new_pod_ip verify_code
  new_pod_ip=$(kctl get pod -n mail -l app=stalwart-mail \
    -o jsonpath='{.items[0].status.podIP}' 2>/dev/null || echo "")
  if [[ -z "$new_pod_ip" ]]; then
    warn "  No pod found after rollout — verification skipped."
    return 0
  fi
  verify_code=$(kctl exec -n platform "$probe_pod" -- \
    curl -s -o /dev/null -w '%{http_code}' --max-time 5 \
    "http://${new_pod_ip}:8080/jmap/session" 2>/dev/null || echo "000")

  if [[ "$verify_code" == "200" || "$verify_code" == "401" ]]; then
    log "  Stalwart 0.16 is in full mode (/jmap/session → ${verify_code}). Bootstrap complete."
  else
    warn "  /jmap/session returned ${verify_code} after rollout — Stalwart may need more time."
    warn "  Wait ~30s then retry: kubectl exec -n platform ${verify_probe_pod} -- curl -sI http://${new_pod_ip}:8080/jmap/session"
  fi
}

# drop_existing_seed_once_objects <rendered.yaml> — remove from the stream every
# `kustomize.toolkit.fluxcd.io/reconcile: disabled` object that already exists.
# Those are seed-once: created by the first install, owned by the platform (or
# the operator) afterwards. Only NotFound counts as absent — any other lookup
# error fails closed, because "could not check" must never mean "overwrite".
drop_existing_seed_once_objects() {
  local rendered="$1" api kind ns name group out listing skip=()
  # Capture first: as a `< <(yq …)` feed a yq FAILURE would read as "no
  # seed-once objects" and the whole stream would be force-applied — the
  # incident this function exists to prevent.
  listing="$(yq -N 'select(.metadata.annotations["kustomize.toolkit.fluxcd.io/reconcile"] == "disabled") | .apiVersion + "|" + .kind + "|" + (.metadata.namespace // "") + "|" + .metadata.name' "$rendered")" \
    || error "cannot enumerate seed-once objects in the render (yq failed) — refusing to apply over a live cluster without that check."
  while IFS='|' read -r api kind ns name; do
    [[ -n "$kind" && -n "$name" ]] || continue
    group=""
    [[ "$api" == */* ]] && group=".${api%/*}"
    local ns_args=()
    [[ -n "$ns" ]] && ns_args=(-n "$ns")
    if out="$(kctl get "${kind,,}${group}" "$name" "${ns_args[@]}" -o name 2>&1)"; then
      skip+=("${api}|${kind}|${ns}|${name}")
      log "  seed-once ${kind} ${ns:+${ns}/}${name} already exists — leaving the live object alone."
    elif ! grep -qE "NotFound|doesn't have a resource type|no matches for kind" <<<"$out"; then
      error "cannot tell whether seed-once ${kind} ${ns:+${ns}/}${name} exists (${out}) — refusing to apply over it."
    fi
  done <<<"$listing"
  (( ${#skip[@]} > 0 )) || return 0
  SKIP_IDS="$(printf '%s\n' "${skip[@]}")" yq -i \
    'select(((.apiVersion + "|" + .kind + "|" + (.metadata.namespace // "") + "|" + .metadata.name) as $id | (strenv(SKIP_IDS) | split("\n") | any_c(. == $id))) | not)' \
    "$rendered" \
    || error "could not remove existing seed-once objects from the render (yq failed) — refusing to apply."
}

apply_platform_manifests() {
  log "Applying platform manifests..."

  # Wait for admission webhooks that gate the kubectl apply -k below.
  # On a fresh cluster, Longhorn's mutator.longhorn.io webhook can take
  # 60-120s after Helm `--wait` returns before its endpoints populate;
  # CNPG's webhook has the same shape. Both are referenced by objects
  # in the platform overlay (Longhorn-class PVCs, the Postgres Cluster
  # CR), so applying before they're ready triggers
  # "no endpoints available for service longhorn-admission-webhook"
  # and aborts under set -e. Caught fresh-install on the
  # testing cluster — same race on staging during initial
  # bootstrap (worked there only because operator re-ran bootstrap
  # after Longhorn settled).
  wait_for_admission_webhooks

  # Clone repo if not already in it.
  local repo_dir=""
  if [[ -f "k8s/base/kustomization.yaml" ]]; then
    repo_dir="."
  else
    # Not running from a repo checkout → ensure a FRESH /opt/insula. Do NOT
    # blindly reuse an existing checkout: a stale one from a prior bootstrap
    # can be missing newer overlays (— an old /opt/insula
    # lacked k8s/overlays/development/kustomization.yaml → "Overlay development
    # not found").
    #
    # Fetch the SAME git ref Flux will reconcile for this env — NOT origin's
    # default branch (main), in ANY environment (platform_seed_ref). A --env dev
    # bootstrap that refreshed /opt/insula to origin HEAD applied MAIN's
    # overlays/development (main's stale system-db storage size) while Flux
    # tracked `development`, and CNPG's refused shrink deadlocked the platform
    # Kustomization. A production `--release-tag` install did the same with an
    # RC on main: the RC's images and DB migrations ran on a "v2026.10.2"
    # install. Only staging without a resolvable source (--skip-flux) still
    # seeds from origin HEAD, and says so.
    local apply_ref=""
    if ! apply_ref="$(platform_seed_ref)" || [[ -z "$apply_ref" ]]; then
      if [[ "$PLATFORM_ENV" != "staging" ]]; then
        error "Cannot determine the git ref Flux reconciles for env=${PLATFORM_ENV} — refusing to seed the platform from an unrelated branch."
      fi
      warn "No resolved Flux source for staging — seeding the platform from origin HEAD; Flux corrects it once its source resolves."
      apply_ref="HEAD"
    fi
    local clone_branch_flag=()
    [[ "$apply_ref" != "HEAD" ]] && clone_branch_flag=(--branch "$apply_ref")
    if [[ -d "/opt/insula/.git" ]]; then
      log "Refreshing existing /opt/insula clone to origin ${apply_ref}..."
      if ! { git -C /opt/insula fetch --depth 1 origin "$apply_ref" 2>/dev/null \
             && git -C /opt/insula reset --hard FETCH_HEAD 2>/dev/null; }; then
        log "  refresh failed — re-cloning"
        rm -rf /opt/insula
        git clone --depth 1 "${clone_branch_flag[@]}" "$REPO_URL" /opt/insula 2>/dev/null || true
      fi
    else
      log "Cloning platform repository (ref=${apply_ref})..."
      rm -rf /opt/insula
      git clone --depth 1 "${clone_branch_flag[@]}" "$REPO_URL" /opt/insula 2>/dev/null || true
    fi
    repo_dir="/opt/insula"
  fi

  if [[ ! -d "${repo_dir}/k8s/base" ]]; then
    warn "k8s/base directory not found, skipping manifest application."
    return 0
  fi

  # Compute hostnames from --domain (operator provides the full base domain).
  # ALL environments use bare apex — no env prefix. The historical staging
  # `<svc>.staging.<domain>` shape was a example.test deployment artefact
  # that confused operators ("admin.testing.example.test 404, but
  # admin.staging.testing.example.test works") and made print_summary
  # lie about the URL. Operators who want a separate cluster per environment
  # should pass distinct --domain values (e.g. testing.example.test vs
  # example.test) — bootstrap doesn't sub-namespace by env.
  local api_host="api.${PLATFORM_DOMAIN}"
  local admin_host="admin.${PLATFORM_DOMAIN}"
  local tenant_host="tenant.${PLATFORM_DOMAIN}"
  log "Hostnames: ${api_host}, ${admin_host}, ${tenant_host}"

  # ADR-053: bootstrap applies the SAME overlay Flux will reconcile for this
  # env, so the imperative install and Flux never diverge. Mirror the
  # env→overlay mapping from install_flux exactly:
  #   dev        → overlays/development  (the cloud DEV-cluster overlay the
  #                                       development branch feeds)
  #   staging    → overlays/staging      (the production mirror that release
  #                                       tags feed)
  #   production → overlays/production
  # The old `staging → development` remap (W1, from the pre-ADR-053 model where
  # staging tracked the development BRANCH) applied the dev overlay's 20Gi
  # system-db patch, but Flux's staging overlay wanted the 2Gi base of the time → CNPG
  # rejects the shrink → the platform Kustomization deadlocks Ready=False
  # ("can't shrink existing storage from 20Gi to 2Gi"). Observed on the first
  # ADR-053 staging re-bootstrap.
  local overlay_env="$PLATFORM_ENV"
  if [[ "$PLATFORM_ENV" == "dev" ]]; then
    overlay_env="development"
  fi
  local overlay_dir="${repo_dir}/k8s/overlays/${overlay_env}"
  mkdir -p "$overlay_dir"

  # ── Unified overlay-apply flow (works for ALL environments) ──────────
  # Every overlay (dev, staging, production) is checked into the repo
  # using literal `${DOMAIN}` placeholders wherever the cluster apex
  # would otherwise be hardcoded. Two converging paths apply the
  # rendered output:
  #   • bootstrap (this script): `kustomize | envsubst | kubectl apply`
  #   • Flux: built-in postBuild.substituteFrom on every reconcile,
  #     reading from the same platform-cluster-config ConfigMap.
  # No on-disk sed; no Flux/bootstrap tug-of-war. See
  # docs/operations/CLUSTER_NETWORK.md (operator section).
  if [[ ! -f "${overlay_dir}/kustomization.yaml" ]]; then
    error "Overlay ${overlay_env} not found at ${overlay_dir}/kustomization.yaml — \
expected k8s/overlays/${overlay_env}/ to exist (dev | development | production)."
  fi

  # If the CM already exists, refuse to overwrite a mismatched DOMAIN
  # or ENV unless the operator explicitly passes --force-domain-change.
  # Re-running bootstrap.sh with a typo'd --domain previously clobbered
  # the CM silently, breaking every Ingress that uses ${DOMAIN} envsubst
  # (admin.${DOMAIN}, tenant.${DOMAIN}, dex.${DOMAIN}, …) and 502'ing
  # the admin panel until the CM was patched back manually. Observed
  # on staging1.
  local existing_domain="" existing_env="" existing_issuer="" existing_mail_ip=""
  local cm_preexisted=false
  if kctl get cm -n flux-system platform-cluster-config >/dev/null 2>&1; then
    cm_preexisted=true
    existing_domain=$(kctl get cm -n flux-system platform-cluster-config -o jsonpath='{.data.DOMAIN}' 2>/dev/null || echo "")
    existing_env=$(kctl get cm -n flux-system platform-cluster-config -o jsonpath='{.data.ENV}' 2>/dev/null || echo "")
    existing_issuer=$(kctl get cm -n flux-system platform-cluster-config -o jsonpath='{.data.CLUSTER_ISSUER_NAME}' 2>/dev/null || echo "")
    existing_mail_ip=$(kctl get cm -n flux-system platform-cluster-config -o jsonpath='{.data.STALWART_EXTERNAL_IP}' 2>/dev/null || echo "")
    if [[ -n "$existing_domain" && "$existing_domain" != "$PLATFORM_DOMAIN" ]]; then
      if [[ "$FORCE_DOMAIN_CHANGE" != "true" ]]; then
        error "Refusing to change platform-cluster-config DOMAIN: existing=${existing_domain} new=${PLATFORM_DOMAIN}.
Re-running bootstrap.sh with a different --domain would overwrite the live cluster's DOMAIN and break every
Ingress / cert / cookie domain pinned to it. Pass --force-domain-change if the rename is intentional, OR
correct your --domain to match the live cluster."
      fi
      warn "DOMAIN change confirmed via --force-domain-change: ${existing_domain} → ${PLATFORM_DOMAIN}. Existing Ingresses + certs will need re-issuance."
    fi
    if [[ -n "$existing_env" && "$existing_env" != "$PLATFORM_ENV" ]]; then
      if [[ "$FORCE_DOMAIN_CHANGE" != "true" ]]; then
        error "Refusing to change platform-cluster-config ENV: existing=${existing_env} new=${PLATFORM_ENV}.
Cross-env re-bootstrap is almost always a mistake (e.g. running --env production on a staging cluster
swaps cert issuers + retention policies). Pass --force-domain-change if intentional."
      fi
      warn "ENV change confirmed via --force-domain-change: ${existing_env} → ${PLATFORM_ENV}."
    fi
  fi

  # Resolve the CLUSTER_ISSUER_NAME to pin into the ConfigMap. The
  # value comes from --cluster-issuer (if passed) or the per-env default
  # (computed in install_cert_manager_issuers). Adding it here lets Flux
  # postBuild substituteFrom resolve `${CLUSTER_ISSUER_NAME}` literals
  # in base manifests (e.g. cert-manager Certificate CRs alongside
  # Traefik IngressRoutes), so a single base manifest works across
  # dev/staging/production without per-overlay literal patches.
  # Mirror the platform-config issuer choice into platform-cluster-config
  # so Flux postBuild substituteFrom resolves ${CLUSTER_ISSUER_NAME} to
  # the same value bootstrap pinned into platform-config above.
  local cluster_issuer_for_cm
  cluster_issuer_for_cm=$(select_cluster_issuer "${PLATFORM_DOMAIN:-}" "${PLATFORM_ENV}")
  # A re-run keeps the LIVE issuer unless the operator explicitly asked for a
  # different one (--acme-server / CLUSTER_ISSUER_NAME). select_cluster_issuer
  # derives its answer from whether the apex resolves to THIS host, so any run
  # from a host the apex does not point at "discovers" LE-staging — a join did
  # exactly that on production and swapped the admin/tenant/webmail certs for
  # untrusted STAGING ones.
  if [[ -n "$existing_issuer" && "$existing_issuer" != "$cluster_issuer_for_cm" \
        && -z "${ACME_SERVER:-}" && -z "${CLUSTER_ISSUER_NAME:-}" ]]; then
    log "Keeping the live CLUSTER_ISSUER_NAME=${existing_issuer} (this run derived ${cluster_issuer_for_cm}; pass --acme-server or CLUSTER_ISSUER_NAME to change it)."
    cluster_issuer_for_cm="$existing_issuer"
  fi

  # STALWART_EXTERNAL_IP — the node's public IPv4 that the staging
  # stalwart-mail overlay binds to Service.spec.externalIPs. Detect it
  # here so Flux postBuild substituteFrom can resolve ${STALWART_EXTERNAL_IP}
  # per-cluster. Previously hardcoded to one server's IP in the overlay,
  # which broke every re-bootstrap onto a new VPS until the literal was
  # hand-edited. --stalwart-external-ip overrides detection.
  local stalwart_external_ip="${STALWART_EXTERNAL_IP_OVERRIDE:-}"
  # Same rule as the issuer: a re-run keeps the live value unless overridden.
  if [[ -z "$stalwart_external_ip" && -n "$existing_mail_ip" ]]; then
    stalwart_external_ip="$existing_mail_ip"
  fi
  if [[ -z "$stalwart_external_ip" ]]; then
    stalwart_external_ip=$(detect_public_ipv4 2>/dev/null || echo "")
  fi
  if [[ -z "$stalwart_external_ip" ]]; then
    warn "detect_public_ipv4 found no public IP — STALWART_EXTERNAL_IP key will be empty. The mail-externalip-reconciler CronJob will fill it in once a worker-role node is detected. Override with --stalwart-external-ip=<IP>."
  fi

  log "Materialising ConfigMap platform-cluster-config (DOMAIN=${PLATFORM_DOMAIN}, ENV=${PLATFORM_ENV}, CLUSTER_ISSUER_NAME=${cluster_issuer_for_cm}, STALWART_EXTERNAL_IP=${stalwart_external_ip:-<unset>})..."
  kctl create configmap platform-cluster-config \
    -n flux-system \
    --from-literal=DOMAIN="${PLATFORM_DOMAIN}" \
    --from-literal=ENV="${PLATFORM_ENV}" \
    --from-literal=CLUSTER_ISSUER_NAME="${cluster_issuer_for_cm}" \
    --from-literal=STALWART_EXTERNAL_IP="${stalwart_external_ip}" \
    --dry-run=client -o yaml | kctl apply -f -

  # seed platform_settings.k3s_{pod,svc}_cidr with the
  # values bootstrap actually passed to k3s. The cluster-trusted-
  # proxies reconciler reads these and inserts matching bootstrap-
  # source rows into cluster_trusted_proxy_ranges, so the operator
  # UI shows the cluster's real CIDRs (not just the RFC1918 baseline).
  # Idempotent — ON CONFLICT updates the existing row so re-running
  # bootstrap with a different --cluster-cidr propagates the change.
  #
  # The values come from cluster_cidr_args(), NOT from install_k3s_server's
  # locals: that function is a sibling in the top-level flow, so its `local`
  # names are out of scope here and the guard that used to read them was
  # always false — see the comment on cluster_cidr_args().
  local pod_cidr_value svc_cidr_value
  read -r pod_cidr_value svc_cidr_value <<<"$(cluster_cidr_args)"
  # Write to a stable ConfigMap (platform namespace) that the backend
  # reads at reconcile time. DB-write here would require credentials
  # we may not have yet; the reconciler bridges into platform_settings.
  log "Seeding platform-cluster-cidrs ConfigMap (pod=${pod_cidr_value}, svc=${svc_cidr_value})..."
  kctl create configmap platform-cluster-cidrs \
    -n platform \
    --from-literal=POD_CIDR="${pod_cidr_value}" \
    --from-literal=SVC_CIDR="${svc_cidr_value}" \
    --dry-run=client -o yaml | kctl apply -f -

  # Dex config injection — only for overlays that ship Dex (dev/staging).
  # Replace any leftover PLACEHOLDER URLs and the generated oauth2-proxy
  # client secret. The ${DOMAIN}-bearing lines are left as placeholders
  # for envsubst to resolve below.
  local dex_config="${overlay_dir}/dex/config.yaml"
  if [[ -f "$dex_config" ]]; then
    log "Updating Dex config (env=${PLATFORM_ENV})..."
    sed -i "s|PLACEHOLDER.example.com|${PLATFORM_DOMAIN}|g" "$dex_config"
    local proxy_secret
    proxy_secret=$(kctl get secret -n platform oauth2-proxy-config -o jsonpath='{.data.OAUTH2_PROXY_CLIENT_SECRET}' 2>/dev/null | base64 -d || echo "")
    if [[ -n "$proxy_secret" ]]; then
      # Match either staging-secret-oauth2-proxy or local-dev-secret-oauth2-proxy
      sed -i "s|staging-secret-oauth2-proxy\|local-dev-secret-oauth2-proxy|${proxy_secret}|g" "$dex_config"
      log "Dex oauth2-proxy client secret synced from generated secret."
    fi
  fi

  # Re-run on an ESTABLISHED cluster (its config existed before this run) that
  # Flux already manages: Flux owns the platform manifests from here on. Do not
  # apply this checkout's render over them — it may be a different version than
  # the cluster's pinned release, and it would force-apply every seed-once
  # (`kustomize.toolkit.fluxcd.io/reconcile: disabled`) object back to its
  # manifest default. On production that reset the CrowdSec community blocklist
  # to off and redirected the platform database's WAL archive.
  if [[ "$cm_preexisted" == true ]] \
     && kctl get kustomization.kustomize.toolkit.fluxcd.io platform -n flux-system >/dev/null 2>&1; then
    log "Platform already installed and Flux-managed — not re-applying manifests from this checkout; requesting a Flux reconcile instead."
    kctl annotate --overwrite kustomization.kustomize.toolkit.fluxcd.io platform -n flux-system \
      "reconcile.fluxcd.io/requestedAt=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >/dev/null 2>&1 \
      || warn "could not request a Flux reconcile (flux-system/platform) — Flux will still reconcile on its own interval."
    return 0
  fi

  if ! command -v envsubst >/dev/null 2>&1; then
    error "envsubst not found on PATH; install gettext-base / gettext."
  fi

  # Without Flux, a re-run still must not overwrite seed-once objects that the
  # platform has owned since the first install (same incident as above). Needs
  # yq to read the rendered stream; refuse rather than clobber when it is absent.
  local seed_once_skip=""
  if [[ "$cm_preexisted" == true ]]; then
    if ! yq --version 2>/dev/null | grep -q mikefarah; then
      error "Re-running on an existing cluster without Flux needs mikefarah yq v4 to protect seed-once objects (kustomize.toolkit.fluxcd.io/reconcile: disabled) from being overwritten — the yq on PATH is missing or a different tool. Install mikefarah yq v4 and re-run."
    fi
    seed_once_skip="yes"
  fi
  log "Rendering overlay with envsubst (DOMAIN=${PLATFORM_DOMAIN}, STALWART_EXTERNAL_IP=${stalwart_external_ip:-<unset>}, CLUSTER_ISSUER_NAME=${cluster_issuer_for_cm}) and applying..."
  # SSA with field-manager=kustomize-controller (Flux's default). Without
  # this, bootstrap uses tenant-side apply and stashes the manifest in
  # `last-applied-configuration`. When Flux later reconciles via SSA, k8s
  # has already added system-managed labels to live Job pods (controller-
  # uid, batch.kubernetes.io/job-name) — Flux sees a phantom diff in
  # `spec.template.metadata.labels` and tries to patch it, but Job
  # `spec.template` is immutable → "field is immutable" → Kustomization
  # stuck Ready=False. Matching field-manager names lets Flux take clean
  # ownership on first reconcile. --force-conflicts is needed because k8s
  # auto-managed labels register as conflicts on first SSA from a new
  # field manager. See project_testing_bootstrap_2026_05_08.md issue 3.
  #
  # envsubst whitelist MUST cover every ${VAR} that appears literally in
  # any overlay this bootstrap might apply. Flux postBuild.substituteFrom
  # reads from platform-cluster-config and resolves the same set on every
  # reconcile, so bootstrap and Flux see identical rendered output. Missing
  # a variable here = the literal `${VAR}` reaches the apiserver and the
  # apply fails ("Invalid value: \"${STALWART_EXTERNAL_IP}\": must be a
  # valid IP address") — caught fresh-install on testing.example.test
  # after the staging stalwart-mail overlay started using
  # ${STALWART_EXTERNAL_IP} (commit 8a1ab700).
  # Retry the apply on transient races. Two known flake classes:
  #
  #   1. Admission-webhook flicker. Longhorn + CNPG webhooks (which
  #      wait_for_admission_webhooks() blocks on above) can drop their
  #      service endpoint AFTER the initial readiness probe — pod GC,
  #      control-plane scheduling, or k3s in-tree controller restarts
  #      between endpoint check and apply landing. Surfaces as
  #      "failed calling webhook" or "no endpoints available for service".
  #
  #   2. CRD-discovery race. When a CRD and a CR of that CRD are in
  #      the same `kubectl apply -k` stream (e.g. plugin-barman-cloud
  #      installs the ObjectStore CRD AND k8s/base/database.yaml
  #      includes a `kind: ObjectStore` CR), kubectl applies the CRD
  #      successfully but the apiserver's REST-mapper hasn't refreshed
  #      its discovery cache before kubectl tries to apply the CR.
  #      Surfaces as "no matches for kind … ensure CRDs are installed
  #      first". Caught fresh-install on testing.example.test
  # — the second bootstrap pass succeeds because the
  #      CRD is already registered, so a retry is the minimal fix
  #      (no need to split into a CRD pre-pass).
  #
  # 6 attempts × 10s backoff = 1 min cap. Hard-fails after exhaustion
  # with the underlying kubectl error.
  # Render ONCE, the way Flux postBuild renders it: the three cluster-config
  # variables substituted AND `$$` unescaped to `$`. envsubst alone leaves the
  # Flux escape (`$${VAR}`, `$$(cmd)`) in place, so every bootstrap apply
  # produced a pod template Flux then changed back — on production a join
  # restarted the mail server three times that way. (The one object Flux does
  # not substitute, Job/stalwart-bootstrap, carries no `$$`; a test guards it.)
  local rendered=""
  trap '[[ -n "${rendered:-}" ]] && rm -f "$rendered"' RETURN EXIT
  rendered="$(mktemp)"
  DOMAIN="${PLATFORM_DOMAIN}" \
  STALWART_EXTERNAL_IP="${stalwart_external_ip}" \
  CLUSTER_ISSUER_NAME="${cluster_issuer_for_cm}" \
    kubectl --kubeconfig="$KUBECONFIG" kustomize "$overlay_dir" \
    | DOMAIN="${PLATFORM_DOMAIN}" \
      STALWART_EXTERNAL_IP="${stalwart_external_ip}" \
      CLUSTER_ISSUER_NAME="${cluster_issuer_for_cm}" \
      envsubst '${DOMAIN} ${STALWART_EXTERNAL_IP} ${CLUSTER_ISSUER_NAME}' \
    | sed 's/\$\$/$/g' > "$rendered" \
    || error "rendering overlay ${overlay_dir} failed"
  if [[ -n "$seed_once_skip" ]]; then
    drop_existing_seed_once_objects "$rendered"
  fi

  local apply_attempt apply_err apply_ok=false
  for apply_attempt in 1 2 3 4 5 6; do
    if apply_err=$(
        kctl apply --server-side --force-conflicts \
                   --field-manager=kustomize-controller -f "$rendered" 2>&1
    ); then
      apply_ok=true
      break
    fi
    # Webhook flake, CRD-discovery race, OR a transient apiserver-unavailable/openapi
    # flake → retry. Any other error → fail fast. The openapi/"unable to handle the
    # request" class shows up when the (single, still-warming) k3s apiserver can't serve
    # its discovery/openapi document under load — kubectl's client-side validation then
    # fails the whole apply. It clears within seconds, so it belongs with the other
    # transients(observed on the VM tier's constrained first-server bootstrap).
    if ! grep -qE 'failed calling webhook|no endpoints available for service|no matches for kind|ensure CRDs are installed first|failed to download openapi|the server is currently unable to handle the request|the server could not find the requested resource|etcdserver: request timed out|connection refused' <<<"$apply_err"; then
      echo "$apply_err" >&2
      error "kubectl apply -k failed with non-retriable error"
    fi
    local race_kind="transient webhook error"
    if grep -qE 'no matches for kind|ensure CRDs are installed first' <<<"$apply_err"; then
      race_kind="CRD-discovery race (CRD applied but not yet in REST mapper)"
    elif grep -qE 'failed to download openapi|the server is currently unable to handle the request|etcdserver: request timed out|connection refused' <<<"$apply_err"; then
      race_kind="apiserver transient (discovery/openapi unavailable under load)"
    fi
    log "  apply attempt ${apply_attempt}/6 hit ${race_kind} — retrying in 10s..."
    sleep 10
    # A webhook whose owner is crash-looping needs longer than 10s: kubelet's
    # back-off doubles per restart, so six flat retries span about a minute. A
    # fresh install died here when longhorn-manager exited on a settings
    # conflict during its own start (a Longhorn race, longhorn#13015/#13204)
    # and came back Ready after its fourth restart — minutes, not seconds.
    # Wait (bounded) for the service the error names to have a ready endpoint.
    local wh_svc
    # `|| true`: most retriable errors name no webhook, and a failed grep in the
    # substitution would end bootstrap under `set -euo pipefail`.
    wh_svc=$(grep -oE 'https://[a-z0-9-]+\.[a-z0-9-]+\.svc' <<<"$apply_err" | head -n1 | sed 's#https://##; s#\.svc$##' || true)
    if [[ -n "$wh_svc" ]]; then
      local wh_name="${wh_svc%%.*}" wh_ns="${wh_svc#*.}" waited=0
      until kctl -n "$wh_ns" get endpointslices -l "kubernetes.io/service-name=${wh_name}" \
              -o jsonpath='{.items[*].endpoints[*].conditions.ready}' 2>/dev/null | grep -q true; do
        (( waited >= 120 )) && break
        sleep 5; waited=$((waited + 5))
      done
      log "  webhook service ${wh_ns}/${wh_name}: waited ${waited}s for a ready endpoint"
    fi
  done
  if [[ "$apply_ok" != "true" ]]; then
    echo "$apply_err" >&2
    error "kubectl apply -k failed after 6 retries — admission webhook or CRD registration never stabilised."
  fi
  log "Platform manifests applied with domain ${PLATFORM_DOMAIN} (env=${PLATFORM_ENV})."
}

# ─── Phase 4: Verification ───────────────────────────────────────────────────

verify() {
  export KUBECONFIG
  log ""
  log "════════════════════════════════════════════════"
  log "VERIFICATION"
  log "════════════════════════════════════════════════"

  # Re-assert the default StorageClass after everything else settles.
  # Longhorn occasionally re-marks local-path as default via k3s's
  # restart behaviour, so running this late is more reliable than
  # running it inline with Longhorn install.
  log "Finalising default StorageClass (longhorn)..."
  kubectl patch storageclass local-path \
    -p '{"metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"false"}}}' 2>/dev/null || true
  kubectl patch storageclass longhorn \
    -p '{"metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"true"}}}' 2>/dev/null || true

  log ""
  log "── Node Status ──"
  kubectl get nodes -o wide

  log ""
  log "── All Pods ──"
  kubectl get pods -A --sort-by=.metadata.namespace

  log ""
  log "── k3s Version ──"
  k3s --version

  log ""
  log "── Helm Releases ──"
  helm_cmd list -A

  log ""
  log "── Ingress Controller ──"
  kctl get svc -n traefik 2>/dev/null || echo "  (not found)"
  kctl get daemonset -n traefik traefik 2>/dev/null || echo "  (traefik daemonset not found)"

  log ""
  log "── Certificates ──"
  kctl get clusterissuer 2>/dev/null || echo "  (not found)"

  log ""
  log "── Firewall ──"
  nft list ruleset 2>/dev/null | head -10 || echo "  (nftables not configured)"

  log ""
  log "════════════════════════════════════════════════"
}

# Configure the Longhorn + DR backup-target via the admin API, if the
# operator passed --backup-target-s3-endpoint. Credentials come from
# env vars BACKUP_TARGET_S3_ACCESS_KEY + BACKUP_TARGET_S3_SECRET_KEY
# — never accepted on the command line. Bootstrap log redacts both
# values (we only print the trailing 4 chars of the access key for
# diagnostics).
#
# Flow: test-draft → create → activate. Test-draft probes S3 connectivity
# before persisting the row, so a typo in endpoint/key fails fast rather
# than leaving a broken row + half-applied Longhorn settings.
#
# Non-fatal: a backup-target misconfig is operationally annoying (DR
# cron jobs warn) but doesn't break the cluster. The operator can edit
# or replace the config via the admin panel.
configure_backup_target_s3() {
  if [[ -z "$BACKUP_TARGET_S3_ENDPOINT" ]]; then
    return 0
  fi

  log ""
  log "── Configuring S3 backup-target ──"

  # Required flag tuple — fail loudly if half-set.
  if [[ -z "$BACKUP_TARGET_S3_BUCKET" || -z "$BACKUP_TARGET_S3_REGION" ]]; then
    warn "  --backup-target-s3-endpoint set but bucket/region missing — skipping."
    warn "  Need: --backup-target-s3-bucket <name> --backup-target-s3-region <region>"
    return 0
  fi

  # Credentials MUST come from env vars. Refuse to proceed if either is
  # missing (rather than silently posting an empty key — the API would
  # accept it and then S3 PUTs would fail later in obscure ways).
  if [[ -z "${BACKUP_TARGET_S3_ACCESS_KEY:-}" || -z "${BACKUP_TARGET_S3_SECRET_KEY:-}" ]]; then
    warn "  --backup-target-s3-endpoint set but env vars BACKUP_TARGET_S3_ACCESS_KEY"
    warn "  and BACKUP_TARGET_S3_SECRET_KEY are not both set — skipping."
    warn "  (Credentials must come from env, never flags, to avoid /proc leak.)"
    return 0
  fi

  local admin_host="admin.${PLATFORM_DOMAIN}"
  local creds_file="/etc/platform/admin-credentials"
  if [[ ! -r "$creds_file" ]]; then
    warn "  ${creds_file} missing/unreadable — backup-target needs admin login."
    return 0
  fi
  local admin_email admin_pw
  admin_email=$(grep '^ADMIN_EMAIL=' "$creds_file" 2>/dev/null | head -1 | cut -d= -f2-)
  admin_pw=$(grep '^ADMIN_PASSWORD=' "$creds_file" 2>/dev/null | head -1 | cut -d= -f2-)
  # First-run creds use a different format — fall back.
  admin_email="${admin_email:-admin@${PLATFORM_DOMAIN}}"
  if [[ -z "$admin_pw" ]]; then
    admin_pw=$(grep -E 'Password' "$creds_file" 2>/dev/null | head -1 | awk '{print $NF}')
  fi
  if [[ -z "$admin_pw" ]]; then
    warn "  Could not extract admin password from ${creds_file} — skipping."
    return 0
  fi

  local ak_tail="${BACKUP_TARGET_S3_ACCESS_KEY: -4}"
  log "  Endpoint: ${BACKUP_TARGET_S3_ENDPOINT}"
  log "  Bucket:   ${BACKUP_TARGET_S3_BUCKET}"
  log "  Region:   ${BACKUP_TARGET_S3_REGION}"
  log "  Prefix:   ${BACKUP_TARGET_S3_PREFIX:-(none)}"
  log "  AccessKey: ...${ak_tail} (length=${#BACKUP_TARGET_S3_ACCESS_KEY})"

  # Build temp files for both the login and config-create JSON
  # bodies. Setting the trap BEFORE mktemp so SIGINT/SIGTERM between
  # mktemp and chmod can't leak a temp file. RETURN trap fires on
  # both normal returns and `return N` exits (bash 4.0+).
  local login_body body
  trap '[[ -n "${login_body:-}" ]] && rm -f "$login_body"; [[ -n "${body:-}" ]] && rm -f "$body"' RETURN INT TERM
  login_body=$(mktemp)
  chmod 600 "$login_body"
  body=$(mktemp)
  chmod 600 "$body"

  # Build the login body via python so passwords with special JSON
  # characters (", \, control chars) don't break the request. The
  # admin password comes from a generated openssl-rand secret and
  # rarely contains these, but the operator may have rotated the
  # creds file before bootstrap.sh re-runs.
  ADMIN_EMAIL_FOR_PY="$admin_email" ADMIN_PW_FOR_PY="$admin_pw" \
  python3 - "$login_body" <<'PY' || { warn "  failed to build login body"; return 0; }
import json, os, sys
try:
  out = {"email": os.environ["ADMIN_EMAIL_FOR_PY"], "password": os.environ["ADMIN_PW_FOR_PY"]}
except KeyError as e:
  sys.exit(f"missing required env var: {e}")
with open(sys.argv[1], "w") as f:
  json.dump(out, f)
PY

  # Acquire admin token via /api/v1/auth/login. -k because LE-staging
  # cert is the bootstrap default and may not be browser-trusted yet.
  # Single 15-second retry: the platform-api Pod might be Ready but
  # the DB connection pool still warming up, returning 5xx on the
  # very first request after the Deployment rolled. One retry covers
  # the typical 10-15s warmup window without burning bootstrap time
  # on a genuinely-broken cluster.
  local token attempt
  token=""
  for attempt in 1 2; do
    token=$(curl -sk -m 15 -X POST -H 'Content-Type: application/json' \
      --data-binary "@${login_body}" \
      "https://${admin_host}/api/v1/auth/login" 2>/dev/null \
      | python3 -c 'import json,sys
try:
  print(json.load(sys.stdin)["data"]["token"])
except Exception:
  pass' 2>/dev/null)
    if [[ -n "$token" ]]; then
      break
    fi
    if [[ $attempt -lt 2 ]]; then
      log "  /api/v1/auth/login: empty token on attempt 1 — retrying in 15s..."
      sleep 15
    fi
  done
  if [[ -z "$token" ]]; then
    warn "  /api/v1/auth/login failed after retry — skipping backup-target config."
    return 0
  fi

  # Build the create-config JSON body. Same pattern: temp file, never
  # on the command line, so credentials don't appear in `ps`/cmdline.
  #
  # The script-global flag vars (BACKUP_TARGET_S3_ENDPOINT, etc.) are
  # set by the CLI parser as plain bash vars, not env. Export them
  # explicitly for the python child process below — but only within
  # this function's scope so they don't leak to other commands.
  BACKUP_TARGET_S3_ENDPOINT="$BACKUP_TARGET_S3_ENDPOINT" \
  BACKUP_TARGET_S3_BUCKET="$BACKUP_TARGET_S3_BUCKET" \
  BACKUP_TARGET_S3_REGION="$BACKUP_TARGET_S3_REGION" \
  BACKUP_TARGET_S3_PREFIX="${BACKUP_TARGET_S3_PREFIX:-}" \
  BACKUP_TARGET_NAME="$BACKUP_TARGET_NAME" \
  BACKUP_TARGET_S3_ACCESS_KEY="$BACKUP_TARGET_S3_ACCESS_KEY" \
  BACKUP_TARGET_S3_SECRET_KEY="$BACKUP_TARGET_S3_SECRET_KEY" \
  python3 - "$body" <<'PY' || { warn "  failed to build config body"; return 0; }
import json, os, sys
try:
  out = {
    "storage_type": "s3",
    "name": os.environ.get("BACKUP_TARGET_NAME", "primary"),
    "s3_endpoint": os.environ["BACKUP_TARGET_S3_ENDPOINT"],
    "s3_bucket": os.environ["BACKUP_TARGET_S3_BUCKET"],
    "s3_region": os.environ["BACKUP_TARGET_S3_REGION"],
    "s3_access_key": os.environ["BACKUP_TARGET_S3_ACCESS_KEY"],
    "s3_secret_key": os.environ["BACKUP_TARGET_S3_SECRET_KEY"],
  }
except KeyError as e:
  sys.exit(f"missing required env var: {e}")
prefix = os.environ.get("BACKUP_TARGET_S3_PREFIX", "")
if prefix:
  out["s3_prefix"] = prefix
with open(sys.argv[1], "w") as f:
  json.dump(out, f)
PY

  # 1. test-draft — probe S3 reachability before persisting.
  log "  Probing S3 connectivity..."
  local draft_resp draft_ok
  draft_resp=$(curl -sk -m 30 -X POST \
    -H "Authorization: Bearer ${token}" \
    -H 'Content-Type: application/json' \
    --data-binary "@${body}" \
    "https://${admin_host}/api/v1/admin/backup-configs/test-draft" 2>/dev/null)
  draft_ok=$(printf '%s' "$draft_resp" | python3 -c 'import json,sys
try:
  print("yes" if json.load(sys.stdin)["data"]["ok"] else "no")
except Exception:
  print("no")' 2>/dev/null)
  if [[ "$draft_ok" != "yes" ]]; then
    warn "  test-draft failed — S3 endpoint/bucket/creds may be wrong. Response:"
    printf '    %s\n' "$(printf '%s' "$draft_resp" | head -c 400)" | sed 's/^/  /'
    return 0
  fi
  log "  Connectivity OK."

  # 2. create — persists the encrypted row.
  log "  Creating backup-config..."
  local create_resp cfg_id
  create_resp=$(curl -sk -m 30 -X POST \
    -H "Authorization: Bearer ${token}" \
    -H 'Content-Type: application/json' \
    --data-binary "@${body}" \
    "https://${admin_host}/api/v1/admin/backup-configs" 2>/dev/null)
  cfg_id=$(printf '%s' "$create_resp" | python3 -c 'import json,sys
try:
  print(json.load(sys.stdin)["data"]["id"])
except Exception:
  pass' 2>/dev/null)
  if [[ -z "$cfg_id" ]]; then
    warn "  create failed:"
    printf '    %s\n' "$(printf '%s' "$create_resp" | head -c 400)" | sed 's/^/  /'
    return 0
  fi
  log "  Created backup-config id=${cfg_id}"

  # 3. activate — triggers the Longhorn reconciler so Longhorn picks
  #    up the URL + creds Secret and tenant snapshots can flow to S3.
  log "  Activating backup-config (reconciles Longhorn BackupTarget)..."
  local activate_rc
  activate_rc=$(curl -sk -m 60 -o /dev/null -w '%{http_code}' \
    -X POST -H "Authorization: Bearer ${token}" -H 'Content-Type: application/json' \
    -d '{}' \
    "https://${admin_host}/api/v1/admin/backup-configs/${cfg_id}/activate" 2>/dev/null)
  if [[ "$activate_rc" != "200" ]]; then
    warn "  activate returned ${activate_rc} — backup-config is created but inactive."
    warn "  Activate via the admin panel: Backups → ${BACKUP_TARGET_NAME} → Activate"
    return 0
  fi
  log "  Backup-target activated."
}

# Real install verification — moves beyond "kubectl get nodes shows
# Ready". Probes the admin-panel HTTPS endpoint at the operator's
# --domain, hits /api/v1/healthz on platform-api, and logs in via the
# seeded admin credentials. Fails loudly on any step that the user
# would notice when they open the browser. Skip cert verification (-k)
# because LE staging issuer is the bootstrap default — the cert chain
# is untrusted intentionally.
verify_install() {
  log ""
  log "── Verifying install ──"
  # The platform-api is path-routed under admin.${PLATFORM_DOMAIN}/api/v1/*
  # (no separate api.<domain> Ingress host). Earlier code used a phantom
  # api_host that returned 404 because nothing actually serves it —
  # bootstrap-only synthetic, not in the rendered overlay.
  local admin_host="admin.${PLATFORM_DOMAIN}"
  local creds_file="/etc/platform/admin-credentials"
  local rc=0

  # CNI portmap chain self-heal — same check install_traefik runs at
  # install time, repeated here because between install_traefik and
  # verify_install we ran apply_platform_manifests (which can roll the
  # Traefik DS pod via Flux's first reconcile) AND wait_for_platform_api
  # (more time for races to happen). If Flux rolled the pod and CNI
  # portmap didn't re-install the chain, all the curl probes below
  # will fail with Connection-refused even though every pod is Running.
  # Caught on testing.example.test — manual operator
  # recycle of the Traefik pod restored access; this call automates it.
  ensure_traefik_cni_portmap "verify-install"

  # Traefik is NOT the only workload publishing a hostPort, and it was the only
  # one with a self-heal. On the fresh dual-stack install
  # CNI-HOSTPORT-DNAT carried jumps for 80/443 and the mail ports but NONE for
  # 23022: the sftp-gateway pod was Running, Ready and listening, the firewall
  # allowed the port, and every external connection was REFUSED — SFTP dead
  # cluster-wide from first boot, with nothing in bootstrap that would notice.
  # These run after the Traefik check because they depend on Flux having applied
  # the workloads; a missing pod is a no-op, not a failure.
  ensure_hostport_dnat "verify-install" "SFTP gateway" "platform-system" "app=sftp-gateway" 23022
  ensure_hostport_dnat "verify-install" "Stalwart mail" "mail" "app=stalwart-mail" 25

  # Re-check the PLUGIN subsystem here too, for the same reason the portmap
  # self-test runs twice: Flux's first reconcile rolls the Traefik DS, and the
  # replacement pod re-downloads its plugins. That second download lands while
  # Calico's control plane (typha / apiserver / kube-controllers) is still
  # converging, so it is the one that actually times out — measured on the DEV
  # bootstrap, where "Loading plugins…" at 12:57:29 failed at
  # 12:57:39 with calico-typha going Ready at 12:57:38 and calico-apiserver at
  # 12:57:43. Only the post-install call existed, and it had already run (and
  # skipped) at 12:50:33, so nothing remediated it: the install finished
  # "successfully" with every pod Running, valid certs, and admin.<apex> +
  # tenant.<apex> returning 404 because every plugin middleware was invalid.
  ensure_traefik_plugins_loaded "verify-install" || true

  # Wait up to 5 min for the platform-api Deployment to finish rolling
  # out — Helm/Flux may still be settling at this point.
  log "  Waiting for platform-api rollout..."
  if ! kctl rollout status -n platform deploy/platform-api --timeout=300s 2>&1 | tail -1; then
    warn "  platform-api rollout did not complete; verification will likely fail."
  fi

  # 1. /healthz — checks API process and DB connectivity.
  log "  Probing https://${admin_host}/api/v1/healthz ..."
  local health
  health=$(curl -sk -m 15 -o /dev/null -w '%{http_code}' \
             -H "Host: ${admin_host}" "https://127.0.0.1/api/v1/healthz" 2>/dev/null || echo "000")
  if [[ "$health" != "200" ]]; then
    warn "  /healthz returned ${health} (expected 200)"
    rc=1
  else
    log "  /healthz: 200 OK"
  fi

  # 2. Admin login — POST /api/v1/auth/login with seeded credentials.
  if [[ ! -f "$creds_file" ]]; then
    warn "  ${creds_file} missing; cannot exercise admin login."
    rc=1
  else
    local admin_email admin_password
    admin_email=$(awk -F= '/^ADMIN_EMAIL=/{print $2}' "$creds_file")
    admin_password=$(awk -F= '/^ADMIN_PASSWORD=/{print $2}' "$creds_file")
    if [[ -z "$admin_email" || -z "$admin_password" ]]; then
      warn "  could not read ADMIN_EMAIL/ADMIN_PASSWORD from ${creds_file}"
      rc=1
    else
      log "  Logging in as ${admin_email}..."
      local login_body
      login_body=$(printf '{"email":"%s","password":"%s"}' "$admin_email" "$admin_password")
      local login_resp login_code
      login_resp=$(curl -sk -m 15 -X POST \
                     -H "Host: ${admin_host}" \
                     -H "Content-Type: application/json" \
                     -d "$login_body" \
                     -w '\n%{http_code}' \
                     "https://127.0.0.1/api/v1/auth/login" 2>/dev/null || true)
      login_code="${login_resp##*$'\n'}"
      local login_json="${login_resp%$'\n'*}"
      if [[ "$login_code" != "200" ]]; then
        warn "  /auth/login returned ${login_code} (expected 200)"
        warn "  body: $(echo "$login_json" | head -c 200)"
        rc=1
      elif ! echo "$login_json" | grep -qE '"accessToken"|"token"'; then
        warn "  /auth/login 200 but no accessToken/token in body: $(echo "$login_json" | head -c 200)"
        rc=1
      else
        log "  /auth/login: 200 OK, access token issued"
      fi
    fi
  fi

  # 3. Admin panel HTTP shell — should redirect HTTP→HTTPS or serve the
  # SPA shell on HTTPS. The exact body doesn't matter; we verify that
  # the Ingress is routing the host to the admin-panel Service.
  log "  Probing https://${admin_host}/ ..."
  local panel_code
  panel_code=$(curl -sk -m 15 -o /dev/null -w '%{http_code}' \
                 -H "Host: ${admin_host}" "https://127.0.0.1/" 2>/dev/null || echo "000")
  case "$panel_code" in
    200|301|302) log "  admin panel: ${panel_code}" ;;
    404)
      warn "  admin panel returned 404 (expected 200/301/302)"
      # A 404 from Traefik means NO ROUTER MATCHED — not a TLS or cert problem.
      # The usual cause on a fresh install is the plugin subsystem having been
      # disabled by a failed download, which drops every router that uses a
      # plugin middleware (platform-ingress carries both panels). Say so here,
      # otherwise the TLS warning further down reads as the explanation.
      if traefik_plugin_logs | grep -qF "$TRAEFIK_PLUGIN_FAIL_MARKER"; then
        warn "    CAUSE: Traefik disabled ALL plugins (a plugin download failed at startup),"
        warn "    so the platform-ingress router was dropped. This is NOT a certificate issue."
        warn "    Fix: kubectl -n traefik delete pod -l app.kubernetes.io/name=traefik"
      fi
      rc=1 ;;
    *) warn "  admin panel returned ${panel_code} (expected 200/301/302)"; rc=1 ;;
  esac

  # 4. Tenant panel reachability — same Ingress class, separate Service.
  # audit: only admin was being checked; a broken tenant
  # panel slipped through bootstrap.
  local tenant_host="tenant.${PLATFORM_DOMAIN}"
  log "  Probing https://${tenant_host}/ ..."
  local tenant_code
  tenant_code=$(curl -sk -m 15 -o /dev/null -w '%{http_code}' \
                  -H "Host: ${tenant_host}" "https://127.0.0.1/" 2>/dev/null || echo "000")
  case "$tenant_code" in
    200|301|302) log "  tenant panel: ${tenant_code}" ;;
    *) warn "  tenant panel returned ${tenant_code} (expected 200/301/302)"; rc=1 ;;
  esac

  # 5. External reachability — talk to the *public* DNS name without
  # Host-header tricks. If the operator's --domain doesn't resolve to
  # this server in public DNS, the panel will be unusable even though
  # everything in the cluster is healthy. We only WARN on failure here
  # (some deployments use split-horizon DNS and the bootstrap host
  # itself can't see the public record). The matching DNS check in
  # select_cluster_issuer is the authoritative gate.
  log "  Probing external https://${admin_host}/ (no Host trick) ..."
  local ext_admin_code
  ext_admin_code=$(curl -sk -m 15 -o /dev/null -w '%{http_code}' \
                     "https://${admin_host}/" 2>/dev/null || echo "000")
  if [[ "$ext_admin_code" == "200" ]]; then
    log "  external admin panel: 200 OK"
  else
    warn "  external admin panel returned ${ext_admin_code} — check DNS / TLS / cert"
  fi

  # 6. TLS chain inspection — confirm the cert served on admin.<domain>
  # is a real Let's Encrypt cert (Issuer CN: R3/R10/R11/E5/E6/E8 etc),
  # not Traefik's self-signed default. If we picked LE-prod via
  # select_cluster_issuer, this MUST be a public CA. If LE-staging,
  # the issuer string contains "STAGING" — also acceptable.
  log "  Inspecting TLS chain on ${admin_host} ..."
  local cert_info issuer_cn
  cert_info=$(echo | openssl s_client -servername "$admin_host" \
                -connect 127.0.0.1:443 -showcerts 2>/dev/null \
                | openssl x509 -noout -issuer -subject -dates 2>/dev/null \
                || echo "")
  if [[ -z "$cert_info" ]]; then
    warn "  could not parse TLS chain on ${admin_host}"
  else
    issuer_cn=$(echo "$cert_info" | awk -F'CN *= *' '/^issuer/{print $2}' | head -1)
    if echo "$issuer_cn" | grep -qiE "TRAEFIK[ -]?DEFAULT|self.signed|untrusted"; then
      warn "  TLS issuer is Traefik default '${issuer_cn}' — cert-manager has NOT issued a real cert yet"
      rc=1
    elif echo "$issuer_cn" | grep -qiE "STAGING"; then
      log "  TLS issuer: ${issuer_cn} (LE-staging — fine for non-public installs)"
    elif [[ -n "$issuer_cn" ]]; then
      log "  TLS issuer: ${issuer_cn} (real CA)"
    else
      warn "  TLS issuer parse failed; cert_info=$cert_info"
    fi
  fi

  if (( rc == 0 )); then
    log "  ✓ verify_install: all checks passed."
  else
    warn "  ✗ verify_install: one or more checks failed (see warnings above)."
    warn "    Bootstrap finished but the admin panel may not be usable yet."
    warn "    Common causes: cert-manager still issuing TLS, DNS not yet"
    warn "    propagated to operator's resolver, ingress controller still"
    warn "    rolling out. Re-run verify_install in a few minutes."
  fi
  return $rc
}

print_summary() {
  local server_ip
  server_ip="$(hostname -I | awk '{print $1}')"

  ui_banner "BOOTSTRAP COMPLETE"
  ui_section "This node"
  ui_line "Server IP:    ${server_ip}"
  ui_line "Domain:       ${PLATFORM_DOMAIN}"
  ui_line "Environment:  ${PLATFORM_ENV}"
  ui_line "Kubeconfig:   ${KUBECONFIG}"
  ui_line "k3s version:  ${K3S_VERSION}"

  ui_section "Endpoints"
  ui_line "Admin:   https://admin.${PLATFORM_DOMAIN}"
  ui_line "Tenant:  https://tenant.${PLATFORM_DOMAIN}"
  ui_line "API:     https://api.${PLATFORM_DOMAIN}"
  # The first thing an operator wants after "here is your admin URL" is the
  # credentials for it. They were written ~700 lines earlier, during secret
  # generation, and had long scrolled away by the time this summary appeared —
  # so the completion screen told you where to log in and not how. Reported by
  # an operator walking a real install.
  #
  # Path is the BRANDED root (ADR-055). /etc/platform is a compatibility symlink
  # to /etc/insula, so both resolve, but the docs say /etc/insula and the two
  # should not disagree in front of someone who is already unsure what to trust.
  if [[ -f /etc/insula/admin-credentials ]]; then
    ui_section "Admin sign-in"
    ui_line "sudo cat /etc/insula/admin-credentials"
    ui_line "(ADMIN_EMAIL + ADMIN_PASSWORD; change the password and remove this file"
    ui_line " once you have created a real admin user)"
  fi

  # Same lesson as the admin-credentials block above: the key-generated
  # notice printed thousands of log lines earlier and scrolled away —
  # operators finished a successful install without knowing the single
  # most important DR artifact existed. Repeat it in the summary.
  if [[ -f "${MARKER_DIR}/operator-key/operator-private.key" ]]; then
    ui_section "Operator age key — IMPORTANT, copy it offline now"
    ui_line "Private key: ${MARKER_DIR}/operator-key/operator-private.key"
    ui_line "This key decrypts every platform secrets bundle (disaster recovery)."
    ui_line "Without it, your secret backups cannot be restored. From your workstation:"
    ui_line "  make secrets-fetch HOST=root@${server_ip}"
    ui_line "then verify the copy and delete the key from this server:"
    ui_line "  shred -u ${MARKER_DIR}/operator-key/operator-private.key"
    ui_line "Lost the key later? 'insula operator-key rotate' mints a new one"
    ui_line "(bundles made before the rotation stay locked to the old key)."
  fi

  ui_section "Installed"
  ui_line "- k3s + Calico CNI"
  ui_line "- Traefik v3 Ingress Controller (DaemonSet, ports 80/443, CrowdSec + ModSecurity-CRS)"
  ui_line "- cert-manager (Let's Encrypt staging + production)"
  ui_line "- Sealed Secrets"
  [[ "$SKIP_FLUX" != true ]] && ui_line "- Flux v2"
  ui_line "- Platform namespaces + RBAC + network policies"

  ui_section "Consoles"
  ui_line "Metrics UI (VictoriaMetrics VMUI, admin-gated):"
  ui_line "  https://admin.${PLATFORM_DOMAIN}/metrics/vmui/"
  ui_line "Longhorn dashboard (admin-gated):"
  ui_line "  https://admin.${PLATFORM_DOMAIN}/longhorn/"

  ui_section "Use kubectl from another machine"
  ui_line "scp root@${server_ip}:${KUBECONFIG} ./kubeconfig.yaml"
  ui_line "sed -i 's/127.0.0.1/${server_ip}/g' kubeconfig.yaml"
  ui_line "export KUBECONFIG=./kubeconfig.yaml"
  ui_line "kubectl get nodes"

  # Post-install smoke is ADVISORY and now runs before this report, so its
  # verdict belongs here — reported once, in context, as one line of an otherwise
  # successful install. It used to trail the report as two yellow warnings
  # ("Smoke FAILED", "Bootstrap exits 0 because …"), which is the last thing on
  # screen and reads as "the install failed" no matter what the banner said.
  if [[ -n "$SMOKE_VERDICT" ]]; then
    ui_section "Post-install checks (advisory)"
    ui_line "$SMOKE_VERDICT"
    if [[ -n "$SMOKE_ADVICE" ]]; then
      ui_line ""
      ui_line "These do not block the install — first-boot timing (Flux still"
      ui_line "reconciling, oauth2-proxy/dex restarting) commonly trips a few."
      ui_line "Re-run once the cluster settles:  make smoke"
      ui_line "$SMOKE_ADVICE"
    fi
  fi
}

# ─── Phase 5: Post-install smoke (advisory) ──────────────────────────────────

# Run the cluster-network smoke suite at the very end of bootstrap and emit
# a clear PASS/FAIL summary. Advisory by default — first-bootstrap timing
# varies (oauth2-proxy + dex CrashLoopBackOff during reconcile is normal),
# so we don't fail bootstrap on smoke FAIL unless the operator opts in via
# --require-smoke-pass. The smoke script lives in the same scripts/ dir as
# this bootstrap (same repo); we resolve its path relative to BASH_SOURCE
# so the function works whether bootstrap was run locally or via --remote.
run_post_install_smoke() {
  if [[ "$SKIP_SMOKE" == "true" ]]; then
    log "Skipping post-install smoke (--skip-smoke)."
    return 0
  fi
  # Resolve smoke script location. In --remote mode the parent
  # bootstrap.sh is scp'd to /tmp/bootstrap.sh ALONE — the smoke script
  # is NOT included. But apply_platform_manifests git-clones the whole
  # repo to /opt/insula/, so the smoke script is available
  # there by the time this function runs. Prefer the cloned-repo path
  # over BASH_SOURCE-relative (which resolves to /tmp on remote runs).
  local smoke_script=""
  for candidate in \
      "/opt/insula/scripts/smoke-test-cluster-network.sh" \
      "${BASH_SOURCE[0]%/*}/smoke-test-cluster-network.sh"; do
    if [[ -f "$candidate" ]]; then
      smoke_script="$candidate"
      chmod +x "$smoke_script" 2>/dev/null || true
      break
    fi
  done
  if [[ -z "$smoke_script" || ! -x "$smoke_script" ]]; then
    warn "smoke script not found in the expected paths — skipping post-install smoke."
    warn "  Looked in: /opt/insula/scripts/, ${BASH_SOURCE[0]%/*}/"
    return 0
  fi

  log ""
  ui_phase "Post-install smoke (advisory)"
  log "Smoke script: $smoke_script"

  # Wait for cluster-settle by checking actual readiness conditions
  # rather than a fixed sleep. Flux Kustomizations are the slowest
  # reconcile path (cert-manager + ingress-nginx admission webhooks
  # + sealed-secrets + platform), so when they're all Ready=True we
  # know the cluster is in a steady state. SMOKE_WAIT_SECONDS becomes
  # the timeout for that wait, not a blind sleep.
  log "Waiting up to ${SMOKE_WAIT_SECONDS}s for Flux Kustomizations to reconcile..."
  if ! KUBECONFIG="$KUBECONFIG" kubectl wait kustomization --all -n flux-system \
      --for=condition=Ready --timeout="${SMOKE_WAIT_SECONDS}s" >/dev/null 2>&1; then
    # `log`, not `warn`: this fires on most first bootstraps (Flux is still
    # reconciling) and it is not something the operator can act on — it is the
    # explanation for the FAILs the advisory smoke is about to report. As a
    # warning it padded the completion tally of a perfectly good install.
    log "Not all Kustomizations reached Ready within ${SMOKE_WAIT_SECONDS}s — running smoke anyway (some FAILs are expected this early)."
  else
    log "All Flux Kustomizations Ready — running smoke."
  fi

  # Overridable so the harness can point it at a writable temp path. Default is
  # unchanged; a real (root) bootstrap never sets it.
  local smoke_log="${SMOKE_LOG_FILE:-/var/log/hosting-platform-bootstrap-smoke.log}"
  log "Running smoke suite — log: $smoke_log"
  # Capture rc without tripping the parent `set -e` (we explicitly
  # decide whether to fatal based on REQUIRE_SMOKE_PASS).
  local rc=0
  KUBECONFIG="$KUBECONFIG" bash "$smoke_script" >"$smoke_log" 2>&1 || rc=$?
  local summary
  summary=$(grep '^\[INFO\] run.summary' "$smoke_log" 2>/dev/null | tail -1 || true)
  # Reduce "[INFO] run.summary — PASS=23 FAIL=4" to just "PASS=23 FAIL=4"; the
  # operator does not need the smoke script's internal event name in a completion
  # report. Matched by PATTERN rather than by stripping around the em-dash
  # separator, so a change to emit()'s framing degrades to the rc fallback
  # instead of leaking "[INFO] run.summary" into the report.
  local counts
  counts=$(grep -o 'PASS=[0-9]\+ FAIL=[0-9]\+' <<<"$summary" | tail -1 || true)
  if [[ $rc -eq 0 ]]; then
    log "Smoke result: PASS (full log at $smoke_log)"
    SMOKE_VERDICT="All cluster-network checks passed${counts:+ (${counts})}."
    SMOKE_ADVICE=""
    return 0
  fi

  # --require-smoke-pass makes this fatal — the operator asked for a gate, so it
  # stays an ERROR and exits here rather than being softened into a report line.
  if [[ "$REQUIRE_SMOKE_PASS" == "true" ]]; then
    # error() exits 1; this never returns.
    error "Smoke FAILED (rc=$rc) and --require-smoke-pass is set. ${summary:-see $smoke_log}"
  fi

  # ADVISORY path. Deliberately `log` (dim), NOT `warn`: this phase cannot fail
  # the install, and rendering it in warning yellow at the very end of a
  # successful run told operators their bootstrap had broken when it had not.
  # The verdict is carried into print_summary instead, where it is read in the
  # context of the install that actually succeeded.
  log "Smoke result: ${counts:-FAILED (rc=$rc)} — advisory, does not block the install."
  log "Full output: $smoke_log"
  SMOKE_VERDICT="${counts:-rc=$rc} — see ${smoke_log}"
  SMOKE_ADVICE="Forensic snapshot:              make diagnose"
  return 0
}

# ─── Main ─────────────────────────────────────────────────────────────────────

# cpu_missing_x86_64_v2 [cpuinfo-file] [arch] — the x86-64-v2 features this CPU
# lacks, space-separated; nothing when it has them all, or is not x86-64.
#
# The mail server (Stalwart, from v0.16.26) is built for x86-64-v2 and exits at
# start on a CPU without these. Physical CPUs have had them for over a decade; a
# virtual machine given a generic CPU model (QEMU's qemu64 / kvm64, the default
# on older Proxmox) has not. The names are /proc/cpuinfo's: pni = SSE3, cx16 =
# CMPXCHG16B, lahf_lm = LAHF/SAHF. Existing clusters get the same check on
# upgrade from platform/host-migrations/2026.10.8/0001-require-x86-64-v2-cpu.sh —
# keep the two flag lists the same.
cpu_missing_x86_64_v2() {
  local cpuinfo="${1:-/proc/cpuinfo}" arch="${2:-$(uname -m)}" flags f missing=""
  [[ "$arch" == "x86_64" ]] || return 0
  flags=" $(grep -m1 '^flags' "$cpuinfo" 2>/dev/null | cut -d: -f2) "
  for f in pni ssse3 cx16 sse4_1 sse4_2 popcnt lahf_lm; do
    [[ "$flags" == *" $f "* ]] || missing+="${missing:+ }$f"
  done
  printf '%s' "$missing"
}

# Outbound mail ports. A provider that blocks them (some do on a newly ordered
# server) makes every send from this node time out: an app's mail, and on a mail
# node the mail server's own delivery. Nothing on the host shows it — the traffic
# leaves and is dropped upstream. Checked here, before anything is installed, and
# afterwards by the security-probe DaemonSet for node health and mail health,
# against the same targets: images/security-probe/outboundmail_test.go keeps this
# list equal to the probe's. Port → public mail servers, tried in order until one
# accepts a TCP connection (closed at once, no SMTP spoken). Overridable with
# OUTBOUND_MAIL_PROBE_TARGETS in the same format; set it empty to skip the check.
OUTBOUND_MAIL_PROBE_TARGETS_DEFAULT="25=gmail-smtp-in.l.google.com,mta5.am0.yahoodns.net,outlook-com.olc.protection.outlook.com;465=smtp.gmail.com,smtp.mail.yahoo.com;587=smtp.gmail.com,smtp.office365.com,smtp.mail.yahoo.com"

# outbound_mail_port_status <port> <host,host…> — prints ONE line:
#   "<port> open <host>"         a target accepted
#   "<port> blocked <answers>"   targets resolved, none accepted
#   "<port> unknown <answers>"   no target resolved: no evidence about the port
# Read-only; at most one dial timeout (OUTBOUND_MAIL_DIAL_TIMEOUT, 5 s) per target.
outbound_mail_port_status() {
  local port="$1" hosts="$2" host rc failures="" reached=false
  local -a _hosts=()
  IFS=',' read -r -a _hosts <<<"$hosts"
  for host in ${_hosts[@]+"${_hosts[@]}"}; do
    host="${host//[[:space:]]/}"
    [[ -n "$host" ]] || continue
    # The name goes into a bash -c string: letters, digits, dots and dashes only.
    if [[ ! "$host" =~ ^[A-Za-z0-9.-]+$ ]]; then
      failures+="${host} is not a host name; "
      continue
    fi
    if ! getent ahosts "$host" >/dev/null 2>&1; then
      failures+="${host} did not resolve; "
      continue
    fi
    reached=true
    rc=0
    timeout "${OUTBOUND_MAIL_DIAL_TIMEOUT:-5}" bash -c "exec 3<>/dev/tcp/${host}/${port}" 2>/dev/null || rc=$?
    if (( rc == 0 )); then
      printf '%s open %s\n' "$port" "$host"
      return 0
    fi
    if (( rc == 124 )); then
      failures+="${host} timed out after ${OUTBOUND_MAIL_DIAL_TIMEOUT:-5}s; "
    else
      failures+="${host} refused or unreachable; "
    fi
  done
  failures="${failures%; }"
  if [[ "$reached" == true ]]; then
    printf '%s blocked %s\n' "$port" "$failures"
  else
    printf '%s unknown %s\n' "$port" "${failures:-no targets}"
  fi
}

# check_outbound_mail_ports — the preflight check. A WARNING, never fatal: the
# block is the provider's and can be lifted after the install, and a node that
# hosts neither mail nor mail-sending apps runs fine without it. Ports are dialled
# in parallel, so a fully blocked host costs one round of timeouts per target.
check_outbound_mail_ports() {
  local spec="${OUTBOUND_MAIL_PROBE_TARGETS-$OUTBOUND_MAIL_PROBE_TARGETS_DEFAULT}"
  if [[ -z "${spec//[[:space:];]/}" ]]; then
    log "  outbound mail port check skipped (OUTBOUND_MAIL_PROBE_TARGETS is empty)"
    return 0
  fi
  local results entry port hosts status rest
  results="$(
    # Split on ';' only — no glob expansion of an operator-supplied value.
    set -f
    IFS=';'
    probes=()
    for entry in $spec; do
      [[ -n "${entry//[[:space:]]/}" ]] || continue
      port="${entry%%=*}"
      port="${port//[[:space:]]/}"
      hosts="${entry#*=}"
      if [[ "$entry" != *=* || ! "$port" =~ ^[0-9]+$ ]]; then
        printf '%s invalid %s\n' "${port:-?}" "not port=host[,host…]"
        continue
      fi
      outbound_mail_port_status "$port" "$hosts" &
      probes+=("$!")
    done
    # The probes by pid, never a bare `wait`: bash 5.3 (Ubuntu 26.04) also
    # waits on background jobs this subshell inherited from its parent, and
    # loops forever on "pid N is not a child of this shell".
    (( ${#probes[@]} == 0 )) || wait "${probes[@]}"
  )"
  local open=() blocked=() unknown=() invalid=() details=()
  while read -r port status rest; do
    [[ -n "$port" ]] || continue
    case "$status" in
      open) open+=("$port") ;;
      blocked) blocked+=("$port"); details+=("${port}: ${rest}") ;;
      invalid) invalid+=("$port") ;;
      *) unknown+=("$port"); details+=("${port}: ${rest}") ;;
    esac
  done < <(sort -n <<<"$results")
  if (( ${#invalid[@]} > 0 )); then
    ui_warn "OUTBOUND_MAIL_PROBE_TARGETS has entries that are not port=host[,host…] ($(IFS=,; printf '%s' "${invalid[*]}")) — they were not checked"
  fi
  (( ${#open[@]} + ${#blocked[@]} + ${#unknown[@]} > 0 )) || return 0
  local unchecked=""
  (( ${#unknown[@]} > 0 )) && unchecked="
Port(s) $(IFS=,; printf '%s' "${unknown[*]}" | sed 's/,/, /g') could not be checked: no target answered DNS."

  if (( ${#blocked[@]} == 0 && ${#unknown[@]} == 0 )); then
    ui_ok "outbound mail ports open: $(IFS=,; printf '%s' "${open[*]}" | sed 's/,/, /g')"
    return 0
  fi
  if (( ${#blocked[@]} > 0 )); then
    local impact="" p
    for p in "${blocked[@]}"; do
      case "$p" in
        25) impact+="
  25: this server cannot deliver mail to other mail servers — do not place the mail server here." ;;
        465|587) [[ "$impact" == *"apps on this server"* ]] || impact+="
  465/587: apps on this server cannot send through a mail server (the platform's own included) — their mail times out." ;;
      esac
    done
    ui_warn "outbound mail port(s) $(IFS=,; printf '%s' "${blocked[*]}" | sed 's/,/, /g') blocked from this server.${impact}
Most often the hosting provider blocks them (some do on a new server until asked); a firewall on or in
front of the server can too. Ask the provider to unblock outbound TCP 25, 465 and 587 for this server.
Bootstrap continues; Node health and Mail health report the ports once the node runs.${unchecked}
$(printf '  %s\n' "${details[@]}")"
    return 0
  fi
  ui_warn "could not check outbound mail port(s) $(IFS=,; printf '%s' "${unknown[*]}" | sed 's/,/, /g'): no target answered DNS — check this server's resolver.
$(printf '  %s\n' "${details[@]}")"
}

# Everything that can be known BEFORE the first mutation, checked before the
# first mutation.
#
# The install is idempotent, so a late failure is recoverable — but it is
# recoverable after twenty minutes and a half-configured host, which is a poor
# experience when the cause was a full disk or an occupied port that could have
# been reported in two seconds. Anything cheap and knowable up front belongs
# here.
#
# FATAL only where continuing cannot work. Everything else is a warning: an
# installer that refuses to run on a machine that would have been fine is its
# own kind of failure, and operators route around checks that cry wolf.
run_preflight() {
  ui_phase "Preflight"
  local fatal=0

  # Tools needed before the installer can fetch anything. python3 is absent
  # deliberately — install_packages auto-installs it, and demanding it here
  # would fail hosts that bootstrap perfectly well.
  local cmd
  for cmd in curl openssl; do
    if command -v "$cmd" >/dev/null 2>&1; then
      ui_ok "${cmd} present"
    else
      ui_fail "${cmd} is required before the installer can fetch anything (apt-get install -y ${cmd} / dnf install -y ${cmd})"
      fatal=1
    fi
  done

  # Disk. k3s + container images + Longhorn need real room; running out mid-way
  # corrupts an install far more annoyingly than refusing up front.
  local free_gb
  free_gb=$(df -BG --output=avail /var 2>/dev/null | tail -1 | tr -dc '0-9')
  free_gb="${free_gb:-0}"
  if (( free_gb < 10 )); then
    ui_fail "/var has ${free_gb}GB free; the platform needs at least 20GB (k3s + images + Longhorn)"
    fatal=1
  elif (( free_gb < 20 )); then
    ui_warn "/var has ${free_gb}GB free — under the 20GB recommendation; image pulls may fail later"
  else
    ui_ok "disk: ${free_gb}GB free on /var"
  fi

  # Memory. 4GB is the documented "try it" floor; below that the control plane
  # thrashes rather than fails cleanly, which is harder to diagnose.
  local mem_mb
  mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)
  if (( mem_mb < 2048 )); then
    ui_fail "${mem_mb}MB RAM; the control plane needs 4GB minimum (see the requirements doc)"
    fatal=1
  elif (( mem_mb < 3800 )); then
    ui_warn "${mem_mb}MB RAM — below the documented 4GB floor; expect eviction pressure"
  else
    ui_ok "memory: ${mem_mb}MB"
  fi

  # CPU. Every node, whatever its role: the mail server can be moved to any of
  # them, and one that cannot start it is found out only when it is.
  local cpu_missing
  cpu_missing="$(cpu_missing_x86_64_v2)"
  if [[ -n "$cpu_missing" ]]; then
    ui_fail "this CPU is not x86-64-v2 (missing: ${cpu_missing}) — the mail server cannot start on it. On a virtual machine, set the CPU type to 'host' or 'x86-64-v2' at the hypervisor and restart the VM (see the requirements doc)"
    fatal=1
  elif [[ "$(uname -m)" == "x86_64" ]]; then
    ui_ok "cpu: x86-64-v2"
  else
    ui_ok "cpu: $(uname -m)"
  fi

  # Ports the platform must own. Only meaningful on a first server — a re-run on
  # an existing cluster finds k3s already holding 6443, which is correct, so the
  # check is skipped once k3s is installed.
  if [[ ! -x /usr/local/bin/k3s ]]; then
    # ss OR netstat — and if NEITHER exists, say the check could not run rather
    # than reporting the ports as free. The first version of this used `command
    # -v ss && ss …`, which on a host without iproute2 silently produced "ports
    # available" while 6443 was genuinely bound: a check that cannot fail is
    # worse than no check, because it reads as evidence.
    local port busy="" probe=""
    if command -v ss >/dev/null 2>&1; then probe=ss
    elif command -v netstat >/dev/null 2>&1; then probe=netstat
    fi
    case "$probe" in
      ss)
        for port in 80 443 6443; do
          ss -Hltn "sport = :${port}" 2>/dev/null | grep -q . && busy+="${port} "
        done ;;
      netstat)
        for port in 80 443 6443; do
          netstat -ltn 2>/dev/null | grep -qE "[:.]${port}[[:space:]]" && busy+="${port} "
        done ;;
    esac
    if [[ -z "$probe" ]]; then
      ui_warn "neither ss nor netstat present — could not verify ports 80/443/6443 are free"
    elif [[ -n "$busy" ]]; then
      ui_fail "port(s) ${busy}already in use — the platform's ingress and API server need them (another web server or k8s?)"
      fatal=1
    else
      ui_ok "ports 80/443/6443 available"
    fi
  fi

  # Clock. cert-manager's ACME exchange and etcd both misbehave on a skewed
  # clock, in ways whose error messages point nowhere near the clock.
  if command -v timedatectl >/dev/null 2>&1; then
    if timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes; then
      ui_ok "clock synchronised"
    else
      ui_warn "clock is not NTP-synchronised — ACME issuance and etcd are both sensitive to skew"
    fi
  fi

  # Outbound mail ports — a warning only (see check_outbound_mail_ports).
  check_outbound_mail_ports

  # IPv6. Surfaced as a decision, not a default, because k3s cannot change
  # cluster CIDRs after install: a node that installs IPv4-only today can only
  # gain IPv6 by being re-bootstrapped. Saying so HERE — before anything is
  # written — is the only moment the operator can act on it for free.
  if [[ "$DUAL_STACK" == true ]]; then
    local ds_v6=""
    ds_v6=$(detect_node_ipv6 2>/dev/null || true)
    if [[ -n "$ds_v6" ]]; then
      ui_ok "dual-stack requested — node IPv6 ${ds_v6}"
    else
      ui_fail "--dual-stack requested but this node has no usable IPv6 address"
      fatal=1
    fi
  elif detect_public_ipv6 >/dev/null 2>&1 && probe_ipv6_egress; then
    # Reachable global v6 but still IPv4-only: only possible via an explicit
    # --no-dual-stack (auto would have enabled it). Worth a hold — the operator
    # is one flag away from serving v6 and cannot change CIDRs later.
    ui_warn "this node has ROUTABLE IPv6 but the cluster will be IPv4-only (--no-dual-stack) — IPv6-only clients will not reach the panels, tenant sites or mail. Cluster CIDRs cannot be changed later without re-bootstrapping."
    hold_for_operator "Drop --no-dual-stack to serve IPv6, or continue IPv4-only."
  elif detect_node_ipv6 >/dev/null 2>&1; then
    # v6 present but not globally routable (ULA-only, or bound-but-unrouted —
    # resolve_dual_stack already warned + held for the latter).
    ui_warn "this node has an IPv6 address but no routable global one — installing IPv4-only. IPv6-only clients will not reach the panels, tenant sites or mail."
  fi

  if (( fatal != 0 )); then
    error "preflight failed — nothing has been changed on this host. Fix the items above and re-run."
  fi
}

# Install the operator CLI (`insula`, cosign-verified) + its self-upgrade and
# host-config converge timers. Best-effort + FAIL-CLOSED: a missing or
# unverified asset is skipped, never fatal — bootstrap's green path does not
# depend on it. The repo root holding platform/VERSION sits at scripts/.. on the
# git-clone path and beside the flattened script on --remote (see the lib copy
# near the top of this file).
#
# CALLED FOR BOTH ROLES, deliberately. This used to run only on the server
# branch, on the reasoning that the CLI is a control-plane operator tool. That
# was wrong: the timers it installs are what apply HOST-migrations, and a worker
# is a host like any other — same kernel knobs, same firewall shape, same
# packages. A worker with no converge timer keeps whatever host state it was
# bootstrapped with, forever, while the control plane moves on.
#
# Observed on staging: three servers on 2026.8.3-rc.8 with
# 0003-pod-cidr-dns-firewall applied and 2 nft rules; the worker still on
# 2026.8.2, migration never applied, 0 nft rules — and nothing reported it,
# because a timer that was never installed emits no failures.
install_platform_ops_cli() {
  local root
  if ! root="$(bootstrap_release_root)"; then
    warn "platform-ops: platform/VERSION not found near ${BOOTSTRAP_SCRIPT_DIR} — skipping CLI install."
    return 0
  fi
  phase_platform_ops "$root" || true
  stamp_host_migration_baseline "$root"
}

# R49: a staging or production cluster applies the platform from the release's
# cosign-signed OCI artifact, not from a git tag: Flux verifies it against the
# platform's key before applying, and a production release is fetched by the
# digest its signed manifest names, so a moved or forged tag is never applied
# (docs/roadmap/CONFIGURABLE_RELEASE_SOURCE.md §3). install_flux still creates
# the git source; the CLI switches once the platform has applied from it, the
# same way host-migration 2026.12.6/0001 switches existing clusters (that one is
# baselined on this fresh node, so it is not run here). DEV follows its branch.
# A failure leaves the cluster on git, which works as before — never fatal.
switch_to_signed_manifests() {
  local bin="${PLATFORM_OPS_BIN:-/usr/local/bin/insula}"
  [[ "$SKIP_FLUX" == true ]] && return 0
  case "$PLATFORM_ENV" in staging|production) ;; *) return 0 ;; esac
  if [[ ! -x "$bin" ]]; then
    warn "the platform applies from its git tag: the insula CLI is not installed, so it was not switched to the signed manifests artifact. Later, on a server: insula platform-source use-oci"
    return 0
  fi
  log "Switching the platform's Flux source to the release's signed manifests artifact..."
  if "$bin" platform-source use-oci --kubeconfig "$KUBECONFIG" --timeout 300; then
    log "Flux applies the platform from the signed manifests artifact."
  else
    warn "the platform still applies from its git tag: the switch to the signed manifests artifact failed (above). Retry on a server: ${bin} platform-source use-oci"
  fi
}

# The release tree this script ships in (holds platform/VERSION): scripts/.. on
# the git-clone path, beside the flattened script on --remote.
bootstrap_release_root() {
  if [[ -r "${BOOTSTRAP_SCRIPT_DIR}/../platform/VERSION" ]]; then
    (cd "${BOOTSTRAP_SCRIPT_DIR}/.." && pwd)
  elif [[ -r "${BOOTSTRAP_SCRIPT_DIR}/platform/VERSION" ]]; then
    printf '%s\n' "${BOOTSTRAP_SCRIPT_DIR}"
  else
    return 1
  fi
}

# stamp_host_migration_baseline <release-root> — a node whose k3s THIS run
# installed already carries the end state of every host-migration up to this
# release (each migration backfills a change bootstrap makes on fresh installs).
# Record that as a baseline so the first hourly converge does not replay the
# whole history. On production a freshly joined server replayed all 36 —
# one re-applied the Calico operator manifest cluster-wide, one restarted k3s
# (a 13 s etcd stall on a 2-member control plane), one began failing hourly.
#
# Only on a FRESH node: a re-run over an existing install may have genuinely
# pending migrations, and the CLI refuses a ledger that already has .done markers.
# phase_platform_ops has just enabled the hourly converge timer; it never fires
# on first enable (no Persistent stamp yet) and its next slot is the hour mark
# plus up to 15 min, so the seconds until this stamp are not a practical race —
# and losing it only means a refusal (exit 3) and the old replay, with a warning.
stamp_host_migration_baseline() {
  local root="$1" bin="${PLATFORM_OPS_BIN:-/usr/local/bin/insula}" version
  [[ "$K3S_FRESH_INSTALL" == true ]] || return 0
  version="$(tr -d '[:space:]' < "${root}/platform/VERSION" 2>/dev/null || true)"
  # An RC (2026.10.3-rc.1) tree already carries that release's bootstrap
  # changes, so its own migrations are part of the baseline too — compare
  # against the release, not the pre-release (SemVer would leave them pending).
  version="${version%%-*}"
  if [[ ! -x "$bin" || -z "$version" ]]; then
    warn "host-migration baseline NOT stamped (operator CLI or platform/VERSION missing) — the first converge will replay every host-migration on this fresh node."
    return 0
  fi
  if "$bin" host-config baseline --up-to "$version"; then
    log "host-migration ledger baselined at ${version} (fresh node — nothing to replay)."
  else
    warn "host-migration baseline failed — the first converge will replay every host-migration on this fresh node. Retry: ${bin} host-config baseline --up-to ${version}"
  fi
}

# ─── Join mode (node-local only) ──────────────────────────────────────────────

# Where the k3s installer writes its units (overridable for the test harness).
K3S_UNIT_DIR="${K3S_UNIT_DIR:-/etc/systemd/system}"

# k3s_unit_has <pattern> — does this host's k3s SERVER unit carry the flag?
k3s_unit_has() {
  [[ -f "${K3S_UNIT_DIR}/k3s.service" ]] && grep -q -- "$1" "${K3S_UNIT_DIR}/k3s.service"
}

# guard_bootstrap_target — refuse when this host's existing k3s contradicts the
# requested mode. Re-running the SAME mode is fine (idempotent convergence); a
# create on a node that joined a cluster would re-install the platform against
# that cluster, which is exactly the incident this split exists to prevent.
guard_bootstrap_target() {
  if [[ "$BOOTSTRAP_MODE" == "create" ]]; then
    if [[ -f ${K3S_UNIT_DIR}/k3s-agent.service ]]; then
      error "This host is a WORKER of an existing cluster (k3s-agent is installed). A create would install a second platform against that cluster.
To re-converge this node, re-run its join: --join-as worker --server <ip> --token <token>."
    fi
    if k3s_unit_has "--server="; then
      error "This host JOINED an existing cluster as a server. A create would re-install the platform against that live cluster.
To re-converge this node, re-run its join: --join-as server --server <ip> --token <token>."
    fi
    return 0
  fi
  if k3s_unit_has "--cluster-init"; then
    error "This host is the FIRST server of its own cluster (--cluster-init). Joining it elsewhere would abandon that cluster.
Uninstall k3s first (/usr/local/bin/k3s-uninstall.sh) if that is really what you want."
  fi
  if [[ "$NODE_ROLE" == "server" && -f ${K3S_UNIT_DIR}/k3s-agent.service ]]; then
    error "This host is already a WORKER (k3s-agent). Promoting it to a server needs k3s-agent-uninstall.sh first."
  fi
  if [[ "$NODE_ROLE" == "worker" && -f ${K3S_UNIT_DIR}/k3s.service ]]; then
    error "This host is already a SERVER (k3s). Demoting it to a worker means removing it from etcd and uninstalling k3s first — see docs/operations/MULTI_NODE_RUNBOOK.md."
  fi
}

# run_join_preflight — before ANYTHING on this host changes: the join target
# must answer, and the token must belong to its cluster. Both used to surface
# only after the host was hardened and k3s installed (and a wrong-cluster token
# only as an opaque k3s retry loop).
run_join_preflight() {
  local url="https://${K3S_SERVER_IP}:6443" ca_file="" reached=false _try
  # The token hashes the RAW /cacerts bytes (trailing newline included), so the
  # body goes to a file — `$(curl …)` strips that newline and every correct
  # token would then read as "another cluster".
  trap '[[ -n "${ca_file:-}" ]] && rm -f "$ca_file"' RETURN
  ca_file="$(mktemp)"
  for _try in 1 2 3 4 5 6; do
    if curl -sk --max-time 5 -o "$ca_file" "${url}/cacerts" 2>/dev/null \
       && grep -q "BEGIN CERTIFICATE" "$ca_file"; then
      reached=true
      break
    fi
    sleep 5
  done
  if [[ "$reached" != true ]]; then
    error "Cannot reach the cluster at ${url} (tried for 30s). Pre-enrol THIS host's IP on the cluster first —
admin panel → Settings → Cluster Networking → Pre-Enroll Node (or a ClusterPendingPeer CR) — then re-run.
Nothing on this host has been changed."
  fi
  # Secure token format: K10<sha256 of the cluster CA bundle>::<user>:<password>.
  if [[ "$K3S_TOKEN" =~ ^K10([0-9a-f]{64}):: ]]; then
    local want="${BASH_REMATCH[1]}" got
    got="$(sha256sum "$ca_file" | awk '{print $1}')"
    if [[ "$got" != "$want" ]]; then
      error "--token belongs to a DIFFERENT cluster: its CA hash does not match the CA served by ${K3S_SERVER_IP}.
Copy the token from /var/lib/rancher/k3s/server/node-token on a server of the cluster you mean to join."
    fi
    ui_ok "join target ${K3S_SERVER_IP} reachable; --token matches its cluster CA"
  else
    ui_warn "--token is not in the K10<ca-hash>:: format — cannot verify before joining that it belongs to ${K3S_SERVER_IP}'s cluster"
  fi
  verify_join_credentials "$ca_file"
  check_join_peer_ports
}

# join_peer_ports_closed — the etcd members (from the preflight) that do not accept
# a connection from this host on :2380, one per line. Empty for a worker.
join_peer_ports_closed() {
  [[ "$NODE_ROLE" == "server" ]] || return 0
  local p
  for p in ${JOIN_PEERS_V4[@]+"${JOIN_PEERS_V4[@]}"} ${JOIN_PEERS_V6[@]+"${JOIN_PEERS_V6[@]}"}; do
    timeout 3 bash -c "exec 3<>/dev/tcp/${p}/2380" 2>/dev/null || printf '%s\n' "$p"
  done
}

# check_join_peer_ports — a joining server's etcd must reach the etcd LEADER on
# :2380, wherever it runs, and a server admits this host only once the
# pre-enrolment has reached its firewall. A closed port is only a warning: a
# server that is down is fine to join around (quorum does not need it), and the
# leader is never one that is down. Waits briefly first — the reconcilers apply a
# fresh pre-enrolment within seconds.
check_join_peer_ports() {
  [[ "$NODE_ROLE" == "server" ]] || return 0
  local closed="" _try
  for _try in 1 2; do
    closed="$(join_peer_ports_closed | xargs)"
    [[ -z "$closed" ]] && { ui_ok "every etcd member accepts this node on port 2380"; return 0; }
    [[ "$_try" == 1 ]] && sleep 10
  done
  ui_warn "etcd member(s) ${closed} do not accept a connection from this node on port 2380.
A server that is down is fine to join around. One that is up has not admitted this node yet — its firewall
reconciler has not applied the pre-enrolment — and if it leads etcd, this join stalls and is undone after
10 minutes. On an existing server, check that one's reconciler: kubectl -n platform-system get pods -o wide | grep firewall-reconciler"
}

# join_auth_header — the Authorization header k3s itself sends for K3S_TOKEN: a
# kubeadm-style bootstrap token <id>.<secret> goes as Bearer; anything else is
# basic auth with the token's password and a user k3s FORCES by role, whatever
# the token says (clientaccess.WithUser — "server" in cluster/bootstrap.go,
# "node" in agent/run.go). So a worker joining with the server token
# (K10…::server:<pw>) authenticates as node:<pw>, accepted while the agent
# token equals the server token (k3s's default). Printed on stdout only, for
# `curl -H @-`, so the secret never reaches a command line.
join_auth_header() {
  local creds="$K3S_TOKEN" user pass
  [[ "$creds" =~ ^K10[0-9a-f]*:: ]] && creds="${creds#*::}"
  if [[ "$creds" =~ ^[a-z0-9]{6}\.[a-z0-9]{16}$ ]]; then
    printf 'Authorization: Bearer %s\n' "$creds"
    return 0
  fi
  if [[ "$creds" == *:* ]]; then pass="${creds#*:}"; else pass="$creds"; fi
  if [[ "$NODE_ROLE" == "server" ]]; then user=server; else user=node; fi
  printf 'Authorization: Basic %s\n' "$(printf '%s:%s' "$user" "$pass" | base64 | tr -d '\n')"
}

# verify_join_credentials <ca_file> — the CA hash only proves the token names
# THIS cluster; its secret is checked here, on the endpoint k3s itself calls next,
# so a wrong, stale or wrong-role token stops the run before anything changes
# (before, it surfaced only as a k3s retry loop after the install). The answer
# also lists the peers seed_firewall_sets must admit:
#   server  GET /db/info — the etcd members (k3s:server role only)
#   worker  GET /v1-k3s/apiservers — every API server (agent/bootstrap roles)
# On a host with no etcd data of its own it also refuses a server join that k3s
# would refuse after installing ("duplicate node name"): a member that already
# STARTED under this node's name or one of its addresses — an earlier attempt
# that got that far before this host was wiped, or the old member of a replaced
# VPS. A member that never started is fine: k3s takes it over. A host that has
# its own etcd data is that member (a re-run on a joined server) and is left to
# install_k3s.
verify_join_credentials() {
  local ca_file="$1" path resp code body self_v4 self_v6 local_addrs fresh=true
  local host learner name id prefix
  if [[ "$NODE_ROLE" == "server" ]]; then path="/db/info"; else path="/v1-k3s/apiservers"; fi
  ensure_python3 || error "python3 is needed to read the cluster's peers from ${K3S_SERVER_IP}, and it could not be installed. Install python3, then re-run.
Nothing on this host has been changed."
  # Body and status in one capture, no temp file: the status is the last line.
  resp="$(join_auth_header | curl -sS --max-time 10 --cacert "$ca_file" -H @- -w '\n%{http_code}' \
            "https://${K3S_SERVER_IP}:6443${path}" 2>/dev/null)" || true
  code="${resp##*$'\n'}"
  body="${resp%$'\n'*}"
  [[ "$resp" == *$'\n'* ]] || body=""
  case "${code:-000}" in
    200) ;;
    401|403)
      if [[ "$NODE_ROLE" == "server" ]]; then
        error "${K3S_SERVER_IP} does not accept --token as a SERVER token (HTTP ${code}). It names the right cluster, but its secret is wrong, or it is the worker (agent) token.
Copy it from /var/lib/rancher/k3s/server/token on any server of this cluster (every server holds the same one), then re-run.
Nothing on this host has been changed."
      fi
      error "${K3S_SERVER_IP} does not accept --token (HTTP ${code}): it is wrong, expired or revoked. A token from the admin panel expires 2 h after the command was generated and is revoked with its pre-enrolment — generate a fresh join command, then re-run.
Nothing on this host has been changed."
      ;;
    *)
      error "Could not check --token with ${K3S_SERVER_IP} (HTTP ${code:-000}${body:+: ${body:0:200}}). The join target answers but cannot confirm the token now — check it (journalctl -u k3s on ${K3S_SERVER_IP}) or join through another server.
Nothing on this host has been changed."
      ;;
  esac
  ui_ok "join target ${K3S_SERVER_IP} accepts --token as a ${NODE_ROLE} token"

  self_v4="$(detect_local_ipv4 2>/dev/null || true)"
  self_v6="$(detect_local_ipv6 2>/dev/null || true)"
  local_addrs=" $(hostname -I 2>/dev/null || true) ${self_v4} ${self_v6} "
  [[ -d "${K3S_DATA_DIR:-/var/lib/rancher/k3s}/server/db/etcd/member" ]] && fresh=false
  JOIN_PEERS_V4=(); JOIN_PEERS_V6=()
  # One "host learner name id" line per peer. Hosts are validated as bare IPs
  # before they reach nft; anything else from the wire is ignored.
  while read -r host learner name id; do
    [[ -n "$host" ]] || continue
    prefix=""
    [[ "$name" =~ ^(.+)-[0-9a-f]{8}$ ]] && prefix="${BASH_REMATCH[1]}"
    if [[ "$NODE_ROLE" == "server" && "$fresh" == true && "$name" != "-" ]] \
       && [[ "$local_addrs" == *" ${host} "* || ( -n "$prefix" && "$prefix" == "$K8S_NODE_NAME" ) ]]; then
      if [[ "$learner" == true ]]; then
        error "The cluster already lists etcd member ${name} (${host}), a learner, for this node: an earlier join started etcd, but this host no longer has its data, so k3s would refuse to join again (\"duplicate node name\").
Remove it on an existing server — insula etcd remove-learner ${id} — then re-run.
Nothing on this host has been changed."
      fi
      error "The cluster already lists etcd member ${name} (${host}), a VOTING member, for this node, but this host has no etcd data — it is a server that was replaced or wiped without being removed. k3s would refuse to join again (\"duplicate node name\").
Remove the old server first: docs/operations/MULTI_NODE_RUNBOOK.md, \"Remove a node permanently\" (member ID ${id}). Then re-run.
Nothing on this host has been changed."
    fi
    if [[ "$local_addrs" == *" ${host} "* ]]; then
      [[ "$name" == "-" ]] && log "  the cluster lists this host as an etcd member that never started (an earlier attempt); k3s takes it over"
      continue
    fi
    # etcd admits one learner at a time (--max-learners defaults to 1), so another
    # host's unfinished join makes this one fail after k3s is installed.
    if [[ "$NODE_ROLE" == "server" && "$learner" == true ]]; then
      error "The cluster already has an unfinished server join: etcd member ${id} ($([[ "$name" == "-" ]] && printf 'never started' || printf '%s' "$name"), ${host}) is still a learner. etcd admits one learner at a time, so this join would fail after installing k3s.
If that server is joining right now, wait until it has finished. Otherwise remove it on an existing server — insula etcd remove-learner ${id} — then re-run.
Nothing on this host has been changed."
    fi
    if [[ "$host" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      JOIN_PEERS_V4+=("$host")
    elif [[ "$host" =~ ^[0-9a-fA-F:]+$ && "$host" == *:* ]]; then
      JOIN_PEERS_V6+=("$host")
    fi
  done < <(join_peers_from "$body")
  local peers="${JOIN_PEERS_V4[*]} ${JOIN_PEERS_V6[*]}"
  peers="$(xargs <<<"$peers")"
  if [[ -n "$peers" ]]; then
    ui_ok "cluster peers this node admits before k3s starts: ${peers}"
  else
    ui_warn "the join target listed no other peers to admit — only ${K3S_SERVER_IP} is admitted until this node's firewall reconciler runs"
  fi
}

# join_peers_from <json> — "host learner name id" per peer from the preflight
# answer: /db/info {"members":[{"ID":…,"name":…,"peerURLs":[…],"isLearner":…}]}
# (an unstarted member has no name → "-") or /v1-k3s/apiservers ["ip:port",…].
# Names are reduced to node-name characters: one line per peer, whatever the wire says.
join_peers_from() {
  python3 -c '
import json, re, sys
from urllib.parse import urlsplit
try:
    d = json.loads(sys.argv[1])
except Exception:
    sys.exit(0)
if isinstance(d, dict):
    for m in d.get("members") or []:
        for u in m.get("peerURLs") or []:
            h = urlsplit(u).hostname
            if h:
                name = re.sub(r"[^a-z0-9.-]", "?", str(m.get("name") or "")) or "-"
                try:
                    mid = int(m.get("ID") or 0)
                except (TypeError, ValueError):
                    mid = 0
                # hex, as etcdctl member list shows it
                print(h, str(bool(m.get("isLearner"))).lower(), name, ("%x" % mid) if mid else "-")
elif isinstance(d, list):
    for a in d:
        h = urlsplit("//" + str(a)).hostname
        if h:
            print(h, "false", "-", "-")
' "$1" 2>/dev/null || true
}

# wait_for_local_node_ready — servers only (a worker has no kubeconfig).
wait_for_local_node_ready() {
  local node _w
  node="${K8S_NODE_NAME}"
  log "Waiting for node ${node} to become Ready (up to 300s)..."
  for _w in $(seq 1 150); do
    if [[ "$(kubectl --kubeconfig="$KUBECONFIG" get node "$node" \
          -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)" == "True" ]]; then
      ui_ok "node ${node} Ready"
      return 0
    fi
    sleep 2
  done
  error "Node ${node} did not become Ready within 300s. Investigate: kubectl describe node ${node}; journalctl -u k3s -n 100"
}

# wait_for_local_pod <namespace> <selector> — a Running+Ready pod of a
# DaemonSet on THIS node; returns 1 (never fatal) after 300s.
wait_for_local_pod() {
  local ns="$1" selector="$2" _w ready
  for _w in $(seq 1 150); do
    ready="$(kubectl --kubeconfig="$KUBECONFIG" -n "$ns" get pod -l "$selector" \
      --field-selector "spec.nodeName=${K8S_NODE_NAME}" \
      -o jsonpath='{.items[0].status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)"
    [[ "$ready" == "True" ]] && return 0
    sleep 2
  done
  return 1
}

# warn_on_even_etcd_members — an even etcd membership tolerates no more
# failures than one member fewer, and 2 is strictly worse than 1: either
# server down = no quorum = no control plane. Said once, loudly, at the moment
# the operator can still act on it (join another server, or re-join as worker).
warn_on_even_etcd_members() {
  local voters
  # Advisory only — a kubectl blip right after the join must not turn a
  # completed join into a failed run (pipefail + set -e would).
  voters="$(kubectl --kubeconfig="$KUBECONFIG" get nodes -l node-role.kubernetes.io/etcd=true \
    --no-headers 2>/dev/null | wc -l)" || return 0
  (( voters > 0 && voters % 2 == 0 )) || return 0
  ui_warn "the cluster now has ${voters} etcd members — quorum is $((voters / 2 + 1)), so it survives only $(( (voters - 1) / 2 )) server failure(s), no more than $((voters - 1)) members would."
  if (( voters == 2 )); then
    ui_warn "with 2 servers, EITHER one going down stops the control plane, every reboot or k3s upgrade of either one blips it, and a permanently lost server needs 'k3s server --cluster-reset' on the survivor."
  fi
  ui_warn "join one more server to reach an odd count, or re-join this node as a worker (docs/operations/MULTI_NODE_RUNBOOK.md)."
}

# run_join_server — a control-plane join. Node-local work ONLY: the cluster
# already has its platform, config, secrets and databases, and this function
# must never write any of them. Everything here targets THIS node's objects.
run_join_server() {
  ui_phase "Preparing this server"
  wait_for_local_node_ready
  # Host tools only (no helm install / flux bootstrap): host-migrations run on
  # every server and some of them call helm/flux to read versions.
  install_helm
  install_flux_cli
  apply_node_labels_and_taints
  tag_longhorn_node_for_system_replicas
  if wait_for_local_pod traefik "app.kubernetes.io/name=traefik"; then
    ensure_traefik_cni_portmap "join"
  else
    warn "no Ready Traefik pod on this node after 300s — ingress on this node's IP is not serving yet."
  fi
  if wait_for_local_pod platform-system "app=sftp-gateway"; then
    ensure_hostport_dnat "join" "SFTP gateway" "platform-system" "app=sftp-gateway" 23022
  fi
  install_platform_ops_cli
  warn_on_even_etcd_members
  local cli_ver
  cli_ver="$(platform_ops_installed_version "${PLATFORM_OPS_BIN:-/usr/local/bin/insula}" 2>/dev/null || true)"
  ui_banner "SERVER JOIN COMPLETE"
  ui_section "This node"
  ui_line "Joined control plane: ${K3S_SERVER_IP}"
  ui_line "k3s status:           $(systemctl is-active k3s 2>/dev/null || echo unknown)"
  ui_line "operator CLI:         ${cli_ver:-not installed}"
  ui_line "host-config timer:    $(systemctl is-active platform-ops-host-config.timer 2>/dev/null || echo inactive)"
  ui_section "Not touched (cluster-wide, owned by the cluster)"
  ui_line "platform config, manifests, secrets, databases, certificates, helm releases"
  ui_section "Verify"
  ui_line "kubectl get nodes -o wide"
}

# run_join_worker — an agent join (no kubeconfig on a worker).
run_join_worker() {
  apply_node_labels_and_taints

  # Workers need the operator CLI too — see install_platform_ops_cli. A worker
  # is a HOST like any other: same kernel, same firewall, same packages, and
  # the same host-migrations apply to it. Without the CLI there is no
  # host-config converge timer, so a worker silently keeps the host state it
  # was born with.
  install_platform_ops_cli

  # Report the binary at its INSTALL path, not whatever `insula` PATH resolves
  # to — a worker's root PATH is not guaranteed to carry /usr/local/bin, and a
  # false "not installed" here would send an operator chasing a non-problem.
  # platform_ops_installed_version prints NOTHING when the binary is absent
  # (it returns 0 early), so an empty result must render as an explicit
  # "not installed" — a blank field reads as "fine" at a glance.
  local worker_cli_ver
  worker_cli_ver="$(platform_ops_installed_version "${PLATFORM_OPS_BIN:-/usr/local/bin/insula}" 2>/dev/null || true)"
  ui_banner "WORKER NODE BOOTSTRAP COMPLETE"
  ui_section "This node"
  ui_line "Joined control plane: ${K3S_SERVER_IP}"
  ui_line "k3s agent status:     $(systemctl is-active k3s-agent 2>/dev/null || echo unknown)"
  ui_line "operator CLI:         ${worker_cli_ver:-not installed}"
  ui_line "host-config timer:    $(systemctl is-active platform-ops-host-config.timer 2>/dev/null || echo inactive)"
  ui_section "Verify from the control plane"
  ui_line "kubectl get nodes"
}

# run_create_cluster — the FIRST server of a NEW cluster: installs the whole
# platform. Also the path of an idempotent re-run on that same first server, so
# every cluster-wide step below must leave an established cluster's live state
# alone (see apply_platform_manifests / generate_platform_secrets).
run_create_cluster() {
  # Calico + platform components only on the control plane.
  # NOTE: apply_node_labels_and_taints (and the server-only NoSchedule
  # taint it carries when host-tenant-workloads=false) is intentionally
  # deferred to AFTER pin_system_components_to_servers — applying the
  # taint earlier blocks the Helm pre-install hooks (ingress-nginx,
  # cert-manager) from scheduling on a single-server install.
  install_calico

  # Phase 3: Platform components
  log ""
  ui_phase "Installing platform components"
  install_helm
  install_flux_cli
  # CrowdSec bouncer key Secret must exist BEFORE install_traefik so
  # the Traefik DaemonSet's volume mount (--set volumes[0].type=secret
  # crowdsec-bouncer-key) finds the Secret on first start; otherwise
  # the pod stays Pending with FailedMount until the Secret lands.
  generate_crowdsec_bouncer_key
  generate_crowdsec_agent_credentials
  install_traefik
  install_cert_manager
  install_sealed_secrets
  install_longhorn
  # M10: CNPG operator (passive — no Cluster CR applied). Installs
  # alongside Longhorn so the Postgres replication activation flow
  # is a single-CR step rather than a multi-phase upgrade when the
  # time comes.
  install_cnpg
  # CRITICAL ORDERING(Cut 3 staging-cutover lesson):
  # generate_platform_secrets MUST run BEFORE install_flux. Flux's
  # Kustomization starts reconciling within seconds of creation; if
  # it applies v016 manifests before stalwart-admin-creds exists, the
  # Stalwart Deployment crashes with "secret not found".
  # Phase 1 (RocksDB): mail-pg-app-credentials is no longer needed.
  # generate_platform_secrets is fully self-contained — it only needs
  # the kube-API + namespaces/Secrets RBAC, which are available right
  # after install_cnpg.
  #
  # System Backup Phase 1.4: --secrets-bundle import runs FIRST so
  # generate_platform_secrets sees the imported Secrets and skips
  # regeneration. No-op when --secrets-bundle is not passed.
  import_secrets_bundle
  generate_platform_secrets
  install_flux
  # M1 C5: pin Helm-managed Deployments to server nodes + add
  # server-only toleration. Runs AFTER all Helm installs so every
  # target Deployment exists by the time we patch it. See function
  # definition above for the split between nodeSelector+toleration
  # (control-plane only) and toleration-only (data plane DaemonSets).
  pin_system_components_to_servers
  # One replica per server for the HA operators (fresh installs; existing
  # clusters get it from host-migration 2026.10.12/0001).
  spread_leader_elect_components
  # Apply the server-only taint AFTER all Helm components have their
  # tolerations patched in by pin_system_components_to_servers — order
  # matters so that ingress-nginx admission webhook, cert-manager
  # webhook, etc. can complete their initial install on a single-node
  # cluster without being evicted by the taint.
  apply_node_labels_and_taints
  create_platform_configmap
  generate_operator_recipient
  apply_platform_manifests
  # Seed ClusterTrustedRange CRs from --allow-source entries. Runs
  # AFTER apply_platform_manifests so the CRDs are guaranteed
  # present. The reconciler converges these CRs into the host nft
  # trusted_ranges_v{4,6} sets — without this seed, the reconciler's
  # atomic flush+add wipes the bootstrap-time-only nft seed on first
  # tick and operator NetBird/workstation access disappears.
  seed_cluster_trusted_range_crs
  # Sister seed for --pre-enroll-peer entries.
  # Same rationale: nft entries seeded in Phase 1 get reaped by the
  # firewall-reconciler unless backed by a Node or ClusterPendingPeer
  # CR. Joining bootstraps would then hit a dropped :6443 because
  # the pre-enrolled entries vanished before they could complete.
  seed_cluster_pending_peer_crs
  # Tag the Longhorn Node CR (.spec.tags + each disk .tags = "system")
  # so the platform's longhorn-system-local StorageClass can schedule
  # replicas. apply_platform_manifests waits for the longhorn admission
  # webhook before applying overlay, so by here the webhook is ready;
  # the function still re-checks defensively. See issue 2 in
  # project_testing_bootstrap_2026_05_08.md.
  tag_longhorn_node_for_system_replicas
  # Stalwart 0.16 first-install bootstrap. Runs after apply_platform_manifests
  # so the stalwart-mail manifests (Deployment, CNPG Cluster, bootstrap Job)
  # exist in the cluster before we wait for them. Skips gracefully when the
  # stalwart-mail overlay was not applied (mail not deployed). Idempotent:
  # re-run is safe when stalwart-admin-creds already exists + full mode.
  # bootstrap_stalwart_v016 is a CLUSTER-WIDE one-time operation owned
  # by the FIRST server (it bootstraps the single stalwart-mail
  # Deployment for the whole cluster). Joins never reach this function.
  bootstrap_stalwart_v016
  # Cut 3: Roundcube webmail PG database+role provisioning.
  # Runs after Stalwart bootstrap so platform CNPG is up + Roundcube
  # secrets exist. Idempotent — DO BLOCK skips if role/db already exist.
  create_roundcube_db
  # Install-time default only; the operator owns it afterwards via the
  # System Backups UI. See the function header for why it is not in the
  # Flux-managed manifest.
  set_default_archive_timeout
  harden_database_connect_acls
  # Cut 3: Stalwart master user (Roundcube SSO impersonator).
  # Runs after bootstrap_stalwart_v016 (so Stalwart is up + the recovery
  # admin can authenticate to the cli). Idempotent — re-runs only update
  # credentials/roles to converge after rotation.
  provision_stalwart_master_user
  # Platform-api's separate bouncer key + pre-registered "platform-api"
  # bouncer name. Runs LATE in phase 3 because it needs the CrowdSec
  # Deployment to be ready (cscli exec). Idempotent — re-runs reuse
  # the existing Secret and skip the cscli bouncers add when the
  # bouncer is already pre-registered.
  generate_platform_api_bouncer_key

  # Tier-1 secrets bundle for offline retrieval. Runs after
  # generate_platform_secrets + generate_operator_recipient + bootstrap_stalwart_v016
  # so all bundled material (including stalwart-admin-creds) exists.
  # See docs/operations/SECRETS_LIFECYCLE.md.
  bundle_bootstrap_secrets

  # Phase 4: Verify
  log ""
  ui_phase "Verifying the install"
  verify
  # Real install verification — actually probe admin login + healthz.
  # Non-fatal (warn only) so a transient cert-manager / DNS issue
  # doesn't fail bootstrap; operator gets a clear message either way.
  verify_install || true
  # Optional: configure the Longhorn + DR backup-target if the
  # operator passed --backup-target-s3-endpoint. Requires the API to
  # be reachable (verify_install just confirmed it). No-op if the
  # endpoint flag is empty. Non-fatal — bootstrap.sh stays a one-shot
  # green path; a misconfigured backup target is a warning the
  # operator handles via the admin panel.
  configure_backup_target_s3 || true

  install_platform_ops_cli
  switch_to_signed_manifests

  # Phase 5: post-install cluster-network smoke. Advisory by default;
  # the operator can wire it into CI with --require-smoke-pass. Create
  # only — joins never reach this function.
  #
  # ORDERING: this runs after every MANDATORY step (an advisory step placed
  # mid-sequence lets an outer timeout skip real work silently) but BEFORE the
  # completion report. The report has to be the last thing on screen — when the
  # advisory smoke printed after it, a handful of first-boot timing failures
  # were the operator's final impression of a successful install.
  run_post_install_smoke

  print_summary
}

main() {
  parse_args "$@"
  check_root
  check_os
  # Declared BEFORE the first ui_phase, or preflight renders "[1/0]". A create
  # runs six: preflight, hardening, k3s, platform components, verification,
  # smoke. A server join runs four (… k3s, preparing this server); a worker join
  # three.
  case "$BOOTSTRAP_MODE:$NODE_ROLE" in
    create:*)     ui_phase_total 6 ;;
    join:server)  ui_phase_total 4 ;;
    *)            ui_phase_total 3 ;;
  esac
  run_preflight
  # Both checks run before ANYTHING on this host changes, so a wrong mode,
  # an unreachable join target or a token for another cluster costs nothing.
  guard_bootstrap_target
  # This node's Kubernetes name — decided before anything that uses it (the
  # join preflight compares it with the cluster's etcd members). Read-only.
  resolve_k8s_node_name
  if [[ "$BOOTSTRAP_MODE" == "join" ]]; then
    run_join_preflight
  fi

  # ADR-055: lay down the branded /var/lib/insula + /etc/insula roots (+ generic
  # compat symlinks) BEFORE any phase writes markers/credentials into them.
  configure_branded_paths

  log "════════════════════════════════════════════════"
  if [[ "$BOOTSTRAP_MODE" == "create" ]]; then
    log "  Hosting Platform — CREATE a new cluster (first server, ${PLATFORM_ENV})"
  else
    log "  Hosting Platform — JOIN ${K3S_SERVER_IP} as ${NODE_ROLE} (node-local only)"
  fi
  log "  k3s ${K3S_VERSION} + Calico ${CALICO_VERSION}"
  log "════════════════════════════════════════════════"
  log ""

  # Phase 1: Server hardening (both roles).
  # Bootstrap does NOT install or enrol VPN/mesh tooling — sysadmin
  # responsibility, performed before this script runs. verify_underlay
  # asserts the operator-claimed underlay is actually up; configure_firewall
  # then auto-detects wt0/tailscale0 and renders cidr-mode rules.
  ui_phase "Hardening the host"
  if [[ "$DRY_RUN" == true ]]; then
    log "DRY-RUN: skipping harden_ssh (no sshd in container)"
  else
    harden_ssh
  fi
  install_packages
  if [[ "$DRY_RUN" != true ]]; then
    configure_node_logging_caps
    configure_traefik_access_log_rotation
    configure_memory_protection
    configure_control_plane_resilience
    configure_graceful_shutdown
    configure_node_net_tuning
    configure_inotify_limits
    configure_longhorn_multipath_blacklist
    pin_k3s_node_name
  fi
  if [[ "$DRY_RUN" == true ]]; then
    log ""
    log "════════════════════════════════════════════════"
    log "  DRY-RUN COMPLETE — OS + packages OK"
    log "  OS:      ${PRETTY_NAME}"
    log "  family:  ${OS_FAMILY}"
    log "════════════════════════════════════════════════"
    return 0
  fi
  verify_underlay
  configure_firewall
  configure_fail2ban
  configure_auto_updates

  # M12: refuse asymmetric joins (e.g. server-2 forgot --cluster-network-cidr
  # while joining a private-network cluster). Only meaningful when both
  # CLUSTER_NETWORK_CIDR and K3S_SERVER_IP are set.
  validate_cluster_network_membership

  # Phase 2: k3s (server or agent depending on role)
  log ""
  ui_phase "Installing Kubernetes (k3s)"
  install_k3s

  case "$BOOTSTRAP_MODE" in
    create) run_create_cluster ;;
    join)
      if [[ "$NODE_ROLE" == "server" ]]; then
        run_join_server
      else
        run_join_worker
      fi
      ;;
    *) error "internal: unresolved bootstrap mode '${BOOTSTRAP_MODE}'" ;;
  esac

  marker_set "bootstrap-complete"
  # Last thing on screen. Carries the warning/error tally, so a run that
  # "succeeded" with four warnings cannot look identical to a clean one — the
  # exact ambiguity that let seven `command not found` errors ride along in
  # green runs for months.
  ui_summary "Bootstrap complete"
}

# Only call main() when the script is executed directly, not when sourced.
# Sourced invocations (e.g. unit tests that need individual helpers like
# generate_operator_recipient) should NOT trigger the full bootstrap path.
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main "$@"
fi
