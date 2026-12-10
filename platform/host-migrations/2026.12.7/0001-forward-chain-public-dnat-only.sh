#!/usr/bin/env bash
# description: firewall forward chain admits outside traffic only on the public ports (80/443, mail, SFTP, tenant ports); NodePorts, externalIP Service ports, pod addresses and banned sources are dropped
# idempotent: no-op once /etc/nftables.conf carries the restricted forward chain AND the
#   live inet filter forward chain ends in its DNAT-port rules and drop. A node with only
#   one of the two redoes that half; the live chain is replaced in one nft transaction.
# allow-paths: /etc/nftables.conf
# blocks-on-failure: no     # ADR-056: tightens a chain; nothing later depends on it
# phase: before-services    # ADR-064: needs nothing from the new release
# interrupts: none
set -euo pipefail
#
# Everything the kernel forwards to a pod passes the forward chain, not the
# input chain: a hostPort (Traefik 80/443, mail, SFTP, tenant ports), a
# NodePort, an externalIP or a LoadBalancer IP is DNAT'd before routing, and a
# packet routed at a pod address needs no DNAT at all. The chain used to accept
# all of it, so any NodePort — every port of a type LoadBalancer Service gets
# one — or Service port behind an externalIP was reachable from the internet,
# whatever the input chain allowed, and the operator blacklist and CrowdSec L4
# bans never applied to hostPort traffic.
#
# From inside the cluster (pods, peers, trusted ranges) everything still passes
# and NetworkPolicy decides. From anywhere else only the ports the input chain
# opens to the public pass, matched on the port the client dialled.
#
# The chain block below is the one bootstrap.sh renders, with this node's pod
# CIDRs read from its own firewall file (scripts/test-host-migration-forward-
# chain.sh asserts the two stay identical).

CONF=/etc/nftables.conf
CP_PORTS='{ 6443, 8443, 10250, 5473, 2379-2380 }'
# The public TCP ports a DNAT may reach: web, mail, SFTP (as the input chain).
PUBLIC_TCP_PORTS=(80 443 25 465 587 143 993 110 995 4190 23022)

if [[ ! -f "$CONF" ]]; then
  echo "host-migration: $CONF absent — node not on the standard nft firewall; skipping."
  exit 0
fi
if ! nft list table inet filter >/dev/null 2>&1; then
  echo "host-migration: no live 'inet filter' table — nftables not loaded on this node?" >&2
  exit 1
fi

# The pod CIDRs this node's firewall already trusts for the control-plane ports
# (bootstrap renders them from --pod-cidr / --pod-cidr-v6).
pod_v4="$(sed -nE "s|^[[:space:]]*ip saddr ([0-9./]+) tcp dport \\{ 6443, 8443, 10250, 5473, 2379-2380 \\} accept.*|\\1|p" "$CONF" | head -1)"
pod_v6="$(sed -nE "s|^[[:space:]]*ip6 saddr ([0-9a-fA-F:./]+) tcp dport \\{ 6443, 8443, 10250, 5473, 2379-2380 \\} accept.*|\\1|p" "$CONF" | head -1)"
if [[ -z "$pod_v4" ]]; then
  echo "host-migration: no pod-CIDR control-plane rule ('ip saddr <cidr> tcp dport $CP_PORTS accept') in $CONF;" >&2
  echo "  cannot tell which addresses are pods. Inspect the firewall file manually." >&2
  exit 1
fi

RULES=(
  "ct state established,related accept"
  "ip  saddr ${pod_v4} accept"
)
[[ -n "$pod_v6" ]] && RULES+=("ip6 saddr ${pod_v6} accept")
RULES+=(
  "ip  saddr @cluster_peers_v4 accept"
  "ip6 saddr @cluster_peers_v6 accept"
  "ip  saddr @trusted_ranges_v4 accept"
  "ip6 saddr @trusted_ranges_v6 accept"
  "ip  saddr @blacklist_v4 drop"
  "ip6 saddr @blacklist_v6 drop"
  "ip  saddr @crowdsec_blocklist_v4 drop"
  "ip6 saddr @crowdsec_blocklist_v6 drop"
  "ct status dnat meta l4proto tcp ct original proto-dst { $(IFS=,; printf '%s' "${PUBLIC_TCP_PORTS[*]}" | sed 's/,/, /g') } accept"
  "ct status dnat meta l4proto tcp ct original proto-dst @tenant_ports_tcp accept"
  "ct status dnat meta l4proto udp ct original proto-dst @tenant_ports_udp accept"
  "counter drop"
)

BLOCK='  # Traffic the kernel forwards to a pod. A hostPort (Traefik 80/443, mail,
  # SFTP, tenant ports), a NodePort, an externalIP or a LoadBalancer IP is
  # DNAT'"'"'d before routing, so it arrives HERE, never at the input chain above,
  # and a packet routed at a pod IP needs no DNAT at all. From inside the
  # cluster (pods, peers, trusted ranges) everything passes and NetworkPolicy
  # decides. From anywhere else only the ports the input chain opens to the
  # public pass, matched on the port the client dialled (ct original): a
  # NodePort, a Service port behind an externalIP or a direct pod address is
  # dropped, as are banned sources. A cloud load balancer that reaches
  # NodePorts needs its source range in trusted_ranges.
  chain forward {
    type filter hook forward priority filter; policy accept;'
for r in "${RULES[@]}"; do BLOCK+=$'\n'"    ${r}"; done
BLOCK+=$'\n''  }'

# ── State checks ─────────────────────────────────────────────────────────────
# The file: the chain block must match exactly. Live: what nft prints back. The
# print form differs between nft releases, so the live check reads structure,
# not text: the rule count, the pod rule, each public port by value, the two
# tenant-port rules and the counted drop last. nft 1.0.6 (Debian 12) prints the
# public-port set untyped, as `0x19 [invalid type], 0x50 [invalid type], …`;
# 1.0.2 and 1.0.9+ print `25, 80, …`. Either reads as the same ports here.
conf_block() { awk '/^  chain forward \{/{f=1} f{print} f&&/^  \}$/{exit}' "$CONF"; }
conf_complete() {
  local want
  want="$(printf '%s\n' "$BLOCK" | awk '/^  chain forward \{/{f=1} f{print}')"
  [[ "$(conf_block)" == "$want" ]]
}
# The public-port set of a chain listing, as sorted decimal ports.
listed_public_ports() {
  local set e n
  set="$(sed -nE 's/.*ct status dnat meta l4proto tcp ct original proto-dst \{ ([^}]*) \} accept.*/\1/p' <<<"$1" | head -1)"
  [[ -n "$set" ]] || return 1
  local -a els
  IFS=',' read -ra els <<<"$set"
  for e in "${els[@]}"; do
    e="${e%%\[*}"; e="${e//[[:space:]]/}"
    [[ "$e" =~ ^(0x[0-9a-fA-F]+|[0-9]+)$ ]] || return 1
    n=$((e))
    printf '%s\n' "$n"
  done | sort -n
}
# Capture, then match: `nft list | grep -q` under pipefail can report nft's
# SIGPIPE as a failure on a large ruleset.
live_complete() {
  local c rules last
  c="$(nft list chain inet filter forward 2>/dev/null)" || return 1
  # Rule lines: everything inside the chain but its type line and the braces.
  rules="$(awk '/^[[:space:]]*chain forward \{/{f=1; next} f&&/^[[:space:]]*\}/{exit} f&&!/^[[:space:]]*type filter hook/{print}' <<<"$c")"
  [[ "$(grep -c . <<<"$rules")" -eq "${#RULES[@]}" ]] || return 1
  last="$(tail -n 1 <<<"$rules")"
  [[ "$last" =~ counter\ packets\ [0-9]+\ bytes\ [0-9]+\ drop ]] || return 1
  [[ "$(listed_public_ports "$c")" == "$(printf '%s\n' "${PUBLIC_TCP_PORTS[@]}" | sort -n)" ]] || return 1
  grep -qF 'ct status dnat meta l4proto tcp ct original proto-dst @tenant_ports_tcp accept' <<<"$c" \
    && grep -qF 'ct status dnat meta l4proto udp ct original proto-dst @tenant_ports_udp accept' <<<"$c" \
    && grep -qE "ip saddr ${pod_v4//./\\.} accept" <<<"$c"
}

if conf_complete && live_complete; then
  echo "host-migration: restricted forward chain already in config + kernel; nothing to do."
  exit 0
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

# ── 1. The running kernel: replace the chain's rules in ONE transaction ──────
# flush + add in a single nft batch, so there is no moment without the
# established rule. Never `nft -f $CONF`: it starts with `flush ruleset` and
# would wipe Calico's and kube-proxy's tables on a running node. A set the
# rules name that this node lacks fails the whole batch, changing nothing.
if ! live_complete; then
  {
    echo "flush chain inet filter forward"
    for r in "${RULES[@]}"; do echo "add rule inet filter forward ${r}"; done
  } > "$tmp_dir/live.nft"
  if ! nft -f "$tmp_dir/live.nft"; then
    echo "host-migration: FAILED to load the restricted forward chain; the live chain is unchanged." >&2
    exit 1
  fi
  echo "host-migration: restricted forward chain loaded into the live ruleset (pods ${pod_v4}${pod_v6:+, ${pod_v6}})"
fi
# nft accepted the batch, so the kernel holds the chain: save it whatever the
# read-back below says, or a print form this script does not know would leave
# a node that is restricted now and open again after its next boot.
readback_ok=1
live_complete || readback_ok=0

# ── 2. Persist into /etc/nftables.conf ───────────────────────────────────────
if ! conf_complete; then
  start="$(awk '/^  chain forward \{/{print NR; exit}' "$CONF")"
  if [[ -z "$start" ]]; then
    echo "host-migration: no '  chain forward {' in $CONF; the live chain is restricted, but the" >&2
    echo "  next boot loads the file's version. Inspect the firewall file manually." >&2
    exit 1
  fi
  end="$(awk -v s="$start" 'NR>s && /^  \}$/{print NR; exit}' "$CONF")"
  if [[ -z "$end" ]]; then
    echo "host-migration: the forward chain in $CONF has no closing '  }'; not editing it." >&2
    exit 1
  fi
  # Take the comment block bootstrap.sh (or this migration) wrote above the
  # chain with it, so a re-render never stacks two.
  first="$start"
  while (( first > 1 )) && sed -n "$((first - 1))p" "$CONF" | grep -qE '^  # '; do first=$((first - 1)); done
  {
    head -n "$((first - 1))" "$CONF"
    printf '%s\n' "$BLOCK"
    tail -n +"$((end + 1))" "$CONF"
  } > "$tmp_dir/nftables.conf"
  # Check-only: never touches the live ruleset.
  if ! nft -c -f "$tmp_dir/nftables.conf" >/dev/null 2>&1; then
    echo "host-migration: $CONF with the restricted forward chain failed 'nft -c'; not saving. The" >&2
    echo "  live chain is restricted until the next boot." >&2
    nft -c -f "$tmp_dir/nftables.conf" >&2 || true
    exit 1
  fi
  tmp="$(mktemp "${CONF}.tmp.XXXXXX")"
  cat "$tmp_dir/nftables.conf" > "$tmp"
  chmod --reference="$CONF" "$tmp"
  mv -f "$tmp" "$CONF"
  if command -v restorecon >/dev/null 2>&1; then restorecon "$CONF" 2>/dev/null || true; fi
  echo "host-migration: wrote the restricted forward chain to $CONF"
fi

if (( ! readback_ok )); then
  echo "host-migration: the live forward chain did not read back as expected (saved to $CONF all" >&2
  echo "  the same); check it by hand:" >&2
  nft list chain inet filter forward >&2 || true
  exit 1
fi
echo "host-migration 0001-forward-chain-public-dnat-only: done."
