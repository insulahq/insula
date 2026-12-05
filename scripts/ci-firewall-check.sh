#!/usr/bin/env bash
# ci-firewall-check.sh — guard against regressions in scripts/bootstrap.sh
# host firewall rules.
#
# Two invariants:
#   1. Every `tcp dport <port> accept` line MUST be a public-surface port
#      (HTTP/HTTPS/SSH/mail) OR appear inside the cluster_allow block
#      (saddr-scoped to @cluster_peers_v{4,6} or @trusted_ranges_v{4,6}).
#      Unrestricted control-plane ports are exactly the regression that
#      caused the IngressNightmare exposure (CVE-2025-1974 advisory
#      ticket from CERT-Bund).
#   2. Every IPv4 saddr scope (`ip saddr @<set>`) MUST have a parallel
#      IPv6 (`ip6 saddr @<set>`) sibling rule, OR be followed by an
#      explicit `# v4-only:` comment justifying the asymmetry. Forces
#      dual-stack symmetry on cluster-internal ports.
#
# Exits non-zero on either violation.

set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT="$REPO_ROOT/scripts/bootstrap.sh"

if [[ ! -f "$SCRIPT" ]]; then
  echo "ci-firewall-check: $SCRIPT not found" >&2
  exit 1
fi

# Ports that are intentionally exposed to the public internet.
# Mail ports (25/465/587/143/993/110/995/4190) are needed on every node
# in case the Stalwart StatefulSet reschedules.
# 23022 is the tenant SFTP/SCP/rsync gateway (files.<apex>) — a hostPort
# DaemonSet on the control-plane servers. It is PUBLIC by nature: tenants
# upload from arbitrary client addresses, so it cannot be saddr-scoped to
# @cluster_peers/@trusted_ranges. Auth is per-tenant password or SSH key
# against the platform backend, and every session is chroot-jailed (ADR-027).
PUBLIC_TCP_PORTS=(80 443 22 25 465 587 143 993 110 995 4190 23022)

is_public_port() {
  local port="$1"
  for p in "${PUBLIC_TCP_PORTS[@]}"; do
    [[ "$port" == "$p" ]] && return 0
  done
  return 1
}

failures=0

# Invariant 1: scan literal `tcp dport NNN accept` lines that are NOT
# inside the cluster_allow heredoc block (cluster_allow is always
# rendered via shell variable expansion, so its lines never appear as
# literal `tcp dport ... accept` in bootstrap.sh).
#
# We walk the heredoc body that defines /etc/nftables.conf.
in_heredoc=0
lineno=0
while IFS= read -r line; do
  lineno=$((lineno + 1))
  if [[ "$line" == *"cat > /etc/nftables.conf <<NFT" ]]; then
    in_heredoc=1
    continue
  fi
  if [[ $in_heredoc -eq 1 && "$line" == "NFT" ]]; then
    in_heredoc=0
    continue
  fi
  [[ $in_heredoc -eq 1 ]] || continue

  # Look for `tcp dport <num> accept` (optionally trailing comment).
  if [[ "$line" =~ ^[[:space:]]*tcp[[:space:]]+dport[[:space:]]+([0-9]+)[[:space:]]+accept ]]; then
    port="${BASH_REMATCH[1]}"
    if ! is_public_port "$port"; then
      echo "FAIL bootstrap.sh:$lineno — unrestricted 'tcp dport $port accept' is not a documented public port"
      echo "      Move into the cluster_allow block (saddr-scoped to @cluster_peers or @trusted_ranges)"
      failures=$((failures + 1))
    fi
  fi
done < "$SCRIPT"

# Invariant 2: dual-stack symmetry inside the bootstrap.sh
# configure_firewall function. For every IPv4 saddr-scoped rule
# (`ip saddr @cluster_peers_v4` or `ip saddr @trusted_ranges_v4`),
# require a matching IPv6 rule (`ip6 saddr @cluster_peers_v6` or
# `ip6 saddr @trusted_ranges_v6`). The legacy literal-CIDR pattern
# (`ip saddr ${CLUSTER_NETWORK_CIDR}`) was retired with always-on
# set mode; if it ever reappears, the regex below will count it as a
# v4-only rule and fail the build until v6 parity is added.
v4_count=$(grep -cE '^\s*ip\s+saddr\s+@(cluster_peers_v4|trusted_ranges_v4)' "$SCRIPT" || true)
v6_count=$(grep -cE '^\s*ip6\s+saddr\s+@(cluster_peers_v6|trusted_ranges_v6)' "$SCRIPT" || true)
allowed_skew=$(grep -c '# v4-only:' "$SCRIPT" || true)

# v6 must match v4 within the allowed_skew tolerance.
if (( v4_count > v6_count + allowed_skew )); then
  echo "FAIL dual-stack asymmetry: v4=$v4_count v6=$v6_count v4-only-markers=$allowed_skew"
  echo "      Each 'ip saddr' control-plane rule needs a parallel 'ip6 saddr'"
  echo "      rule, or a '# v4-only:' marker explaining the omission."
  failures=$((failures + 1))
fi

# Invariant 3: --ssh-via-mesh renders correctly.
# Default path: `tcp dport 22 accept` literal must be reachable in
# bash via the default `ssh_rule=` assignment. Mesh-on path: when
# SSH_VIA_MESH_IFACE is non-empty, the rendered rule MUST scope to
# `iif "<iface>"` AND seed both trusted_ranges_v4/v6 saddr fallbacks.
# Without these, an operator could lose SSH access on a non-mesh
# cluster (regression) OR be unable to recover via --allow-source if
# the mesh agent goes down (a different regression).
if ! grep -q 'local ssh_rule=".*tcp dport 22 accept' "$SCRIPT"; then
  echo "FAIL --ssh-via-mesh: default ssh_rule assignment missing the literal 'tcp dport 22 accept' fallback"
  echo "      bootstrap.sh must keep public :22 as the DEFAULT path; --ssh-via-mesh is opt-in only"
  failures=$((failures + 1))
fi
if ! grep -qE 'iif \\?"\$\{SSH_VIA_MESH_IFACE\}\\?" tcp dport 22 accept' "$SCRIPT"; then
  echo "FAIL --ssh-via-mesh: scoped path missing 'iif \"\${SSH_VIA_MESH_IFACE}\" tcp dport 22 accept'"
  failures=$((failures + 1))
fi
if ! grep -q 'ip  saddr @trusted_ranges_v4 tcp dport 22 accept' "$SCRIPT" || \
   ! grep -q 'ip6 saddr @trusted_ranges_v6 tcp dport 22 accept' "$SCRIPT"; then
  echo "FAIL --ssh-via-mesh: trusted_ranges_v4/v6 SSH fallback rules missing"
  echo "      Without these, --allow-source cannot recover SSH access when the mesh agent is down"
  failures=$((failures + 1))
fi

# Invariant 4 (F1): crowdsec_blocklist drop rules MUST appear AFTER the
# `ct state established,related accept` line and BEFORE any port accept
# rule. Wrong order means either:
#   - drop BEFORE ct established → kills in-flight SSH sessions for
#     operators whose IP just got banned (operator lockout)
#   - drop AFTER any port accept → banned IP can still reach that port
#     (enforcement bypass for the public surface)
ct_line=$(grep -nE '^\s*ct state established,related accept' "$SCRIPT" | head -1 | cut -d: -f1)
v4_drop_line=$(grep -nE '^\s*ip\s+saddr @crowdsec_blocklist_v4 drop' "$SCRIPT" | head -1 | cut -d: -f1)
v6_drop_line=$(grep -nE '^\s*ip6 saddr @crowdsec_blocklist_v6 drop' "$SCRIPT" | head -1 | cut -d: -f1)
first_accept_line=$(grep -nE '^\s*tcp dport [0-9]+ accept' "$SCRIPT" | head -1 | cut -d: -f1)

if [[ -z "$v4_drop_line" || -z "$v6_drop_line" ]]; then
  echo "FAIL F1: crowdsec_blocklist drop rules missing from input chain"
  echo "      Expected: 'ip  saddr @crowdsec_blocklist_v4 drop' + 'ip6 saddr @crowdsec_blocklist_v6 drop'"
  failures=$((failures + 1))
elif [[ -z "$ct_line" ]] || (( v4_drop_line < ct_line )) || (( v6_drop_line < ct_line )); then
  echo "FAIL F1: crowdsec_blocklist drop must appear AFTER 'ct state established,related accept'"
  echo "      Otherwise banning an operator's own IP terminates their in-flight SSH session."
  failures=$((failures + 1))
elif [[ -n "$first_accept_line" ]] && ( (( v4_drop_line > first_accept_line )) || (( v6_drop_line > first_accept_line )) ); then
  echo "FAIL F1: crowdsec_blocklist drop must appear BEFORE any 'tcp dport NNN accept'"
  echo "      Otherwise banned IPs can still reach the public surface (e.g. SSH on :22, HTTPS on :443)."
  failures=$((failures + 1))
fi

# Invariant 5 (F7): operator blacklist drop rules MUST appear AFTER
# `ct state established,related accept` (so an operator who bans their
# own IP keeps the in-flight session) and BEFORE any port accept (so a
# banned IP reaches nothing) — same lockout reasoning as Invariant 4.
# The blacklist drop should precede the crowdsec drop (permanent before
# TTL'd) but the only hard ordering requirement is the ct/accept window.
bl_v4_drop_line=$(grep -nE '^\s*ip\s+saddr @blacklist_v4 drop' "$SCRIPT" | head -1 | cut -d: -f1)
bl_v6_drop_line=$(grep -nE '^\s*ip6 saddr @blacklist_v6 drop' "$SCRIPT" | head -1 | cut -d: -f1)

if [[ -z "$bl_v4_drop_line" || -z "$bl_v6_drop_line" ]]; then
  echo "FAIL F7: blacklist drop rules missing from input chain"
  echo "      Expected: 'ip  saddr @blacklist_v4 drop' + 'ip6 saddr @blacklist_v6 drop'"
  failures=$((failures + 1))
elif [[ -z "$ct_line" ]] || (( bl_v4_drop_line < ct_line )) || (( bl_v6_drop_line < ct_line )); then
  echo "FAIL F7: blacklist drop must appear AFTER 'ct state established,related accept'"
  failures=$((failures + 1))
elif [[ -n "$first_accept_line" ]] && ( (( bl_v4_drop_line > first_accept_line )) || (( bl_v6_drop_line > first_accept_line )) ); then
  echo "FAIL F7: blacklist drop must appear BEFORE any 'tcp dport NNN accept'"
  failures=$((failures + 1))
fi

# Invariant 5b: dual-stack set declarations exist for the blacklist.
if ! grep -qE '^\s*set blacklist_v4 \{' "$SCRIPT" || ! grep -qE '^\s*set blacklist_v6 \{' "$SCRIPT"; then
  echo "FAIL F7: blacklist_v4/blacklist_v6 set declarations missing"
  failures=$((failures + 1))
fi

# F8 — the firewall must survive a reboot on the RHEL family, whose nftables.service
# loads /etc/sysconfig/nftables.conf, not /etc/nftables.conf (a Rocky node ran with
# no platform firewall after its first reboot).
if ! grep -qF "include \"/etc/nftables.conf\"" "$SCRIPT" \
   || ! grep -qF '/etc/sysconfig/nftables.conf' "$SCRIPT"; then
  echo "FAIL F8: bootstrap.sh does not make the RHEL-family nftables.service load /etc/nftables.conf at boot"
  failures=$((failures + 1))
fi

# F9 — DHCPv6 replies (link-local :547 → :546) are never "established"; without the
# accept a DHCPv6-addressed node loses its IPv6 at the next renewal.
if ! grep -qE '^\s*ip6 saddr fe80::/10 udp sport 547 udp dport 546 accept' "$SCRIPT"; then
  echo "FAIL F9: the DHCPv6 client accept is missing from the input chain"
  failures=$((failures + 1))
fi

# F10 — the IPv6 fragment guard (CVE-2026-139281) must run BEFORE conntrack
# reassembles fragments (nf_defrag_ipv6, prerouting priority -400): at -400 or
# later it sees the reassembled packet and drops nothing.
guard_block=$(awk '/^[[:space:]]*chain frag_guard \{/ {on=1} on {print} on && /^[[:space:]]*\}[[:space:]]*$/ {exit}' "$SCRIPT")
guard_prio=$(grep -oE 'type filter hook prerouting priority -?[0-9]+;' <<<"$guard_block" | grep -oE -- '-?[0-9]+' || true)
if [[ -z "$guard_block" ]] \
   || ! grep -qE '^[[:space:]]*ip6 nexthdr != 44 exthdr frag exists counter drop[[:space:]]*$' <<<"$guard_block"; then
  echo "FAIL F10: the IPv6 fragment guard chain (frag_guard) or the drop rule inside it is missing"
  failures=$((failures + 1))
elif [[ -z "$guard_prio" ]]; then
  echo "FAIL F10: frag_guard must hook prerouting with a numeric priority below -400"
  failures=$((failures + 1))
elif (( guard_prio >= -400 )); then
  echo "FAIL F10: frag_guard runs at prerouting priority $guard_prio — it must be below -400 to run before reassembly"
  failures=$((failures + 1))
fi

if (( failures > 0 )); then
  echo
  echo "✗ $failures firewall-rule violation(s) in $SCRIPT"
  exit 1
fi

echo "✓ bootstrap.sh firewall rules: $v4_count v4 / $v6_count v6 scoped, all public ports documented, --ssh-via-mesh paths verified, F1 crowdsec_blocklist + F7 operator-blacklist drops ordered correctly, F10 IPv6 fragment guard before reassembly."
