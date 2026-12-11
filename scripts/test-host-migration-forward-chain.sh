#!/usr/bin/env bash
# Clean-room test for 2026.12.7/0001-forward-chain-public-dnat-only.sh.
# Needs nftables, iproute2 and socat, as root in a container: the migration
# applies to the LIVE ruleset. The packet part (Test 7) also needs network
# namespaces (docker --privileged) and is skipped, loudly, without them.
#
# Asserts:
#   1. on a node with the old accept-all forward chain, the restricted chain is
#      loaded live and persisted, without a `flush ruleset` (a canary table
#      survives), and the block is the one bootstrap.sh renders;
#   2. a re-run is a no-op;
#   3. conf restricted but the kernel lost it → live restored, conf untouched;
#   4. a dual-stack node gets its IPv6 pod CIDR too, matching bootstrap.sh;
#   5. a conf without the pod-CIDR rule → refused, live chain untouched;
#   6. no /etc/nftables.conf → skipped;
#   7. packets through a DNAT: public hostPort open, NodePort and direct pod
#      address closed, trusted range open, banned source closed, pod egress
#      open, a tenant port open once in tenant_ports_tcp.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$HERE/platform/host-migrations/2026.12.7/0001-forward-chain-public-dnat-only.sh"
BOOTSTRAP="$HERE/scripts/bootstrap.sh"
pass=0; fail=0
ok(){ echo "  ok: $*"; pass=$((pass+1)); }
no(){ echo "  FAIL: $*"; fail=$((fail+1)); }
WORK="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK"; nft flush ruleset 2>/dev/null || true
  ip netns del fwd-client 2>/dev/null || true; ip netns del fwd-pod 2>/dev/null || true
  ip link del fwd-c0 2>/dev/null || true; ip link del fwd-p0 2>/dev/null || true
}
trap cleanup EXIT

# The firewall as an install before this release renders it (abridged input chain).
old_conf() { # $1 = v6 pod CIDR or empty
local v6_cp=""
[[ -n "$1" ]] && v6_cp=$'\n'"    ip6 saddr $1 tcp dport { 6443, 8443, 10250, 5473, 2379-2380 } accept"
cat <<NFT
#!/usr/sbin/nft -f

flush ruleset

table inet filter {
  set tenant_ports_tcp {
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
  set crowdsec_blocklist_v4 {
    type ipv4_addr
    flags interval,timeout
  }
  set crowdsec_blocklist_v6 {
    type ipv6_addr
    flags interval,timeout
  }
  set blacklist_v4 {
    type ipv4_addr
    flags interval
  }
  set blacklist_v6 {
    type ipv6_addr
    flags interval
  }

  chain input {
    type filter hook input priority filter; policy drop;

    iif "lo" accept
    ct state established,related accept
    tcp dport 443 accept
    ip saddr 10.42.0.0/16 tcp dport { 6443, 8443, 10250, 5473, 2379-2380 } accept${v6_cp}
    tcp dport @tenant_ports_tcp accept

    counter drop
  }

  chain forward {
    type filter hook forward priority filter; policy accept;
    ct state established,related accept
  }

  chain output {
    type filter hook output priority filter; policy accept;
  }
}
NFT
}

load_live() { nft -f "$1"; nft add table inet marker_canary; }
run_migration() { CONF="$1" bash -c 'sed "s#/etc/nftables.conf#$CONF#g" "$0" | env -i PATH="$PATH" HOME=/root bash' "$SCRIPT"; }
live_fwd() { nft list chain inet filter forward 2>/dev/null; }
fwd_block() { awk '/^  # Traffic the kernel forwards to a pod\./ {on=1} on {print} on && /^  }$/ {exit}' "$1"; }
# bootstrap.sh's block with its variables filled as the installer fills them.
boot_block() { # $1 = v4 pod CIDR, $2 = v6 pod CIDR or empty
  local v6=""
  [[ -n "$2" ]] && v6=$'\n'"    ip6 saddr $2 accept"
  fwd_block "$BOOTSTRAP" | awk -v v4="$1" -v v6="$v6" '{
    gsub(/\$\{POD_CIDR_V4\}/, v4)
    gsub(/\$\{pod_cidr_forward_v6_rule\}/, v6)
    print }'
}
# The live chain's public-port rule, read by value: nft 1.0.4 and 1.0.6
# (Amazon Linux 2023, Debian 12) print this set untyped, as
# `0x19 [invalid type], …`, other releases as `25, 80, …`.
public_ports_live() { # $1 = chain listing → 0 when the set holds exactly the public ports
  local set e
  set="$(sed -nE 's/.*ct status dnat meta l4proto tcp ct original proto-dst \{ ([^}]*) \} accept.*/\1/p' <<<"$1" | head -1)"
  [[ -n "$set" ]] || return 1
  local -a els got=()
  IFS=',' read -ra els <<<"$set"
  for e in "${els[@]}"; do
    e="${e%%\[*}"; e="${e//[[:space:]]/}"
    [[ "$e" =~ ^(0x[0-9a-fA-F]+|[0-9]+)$ ]] || return 1
    got+=("$((e))")
  done
  [[ "$(printf '%s\n' "${got[@]}" | sort -n | tr '\n' ' ')" == "25 80 110 143 443 465 587 993 995 4190 23022 " ]]
}

echo "== Test 1: restricted chain loaded live + persisted =="
T="$WORK/nftables.conf"; old_conf "" > "$T"; load_live "$T"
out="$(run_migration "$T")"; echo "$out" | sed 's/^/    /'
c="$(live_fwd)"
public_ports_live "$c" && ok "live: public DNAT ports accepted" || no "live DNAT rule missing: $c"
grep -qF 'ip saddr 10.42.0.0/16 accept' <<<"$c" && ok "live: pod CIDR read from the conf" || no "live pod rule missing"
grep -qE 'counter packets [0-9]+ bytes [0-9]+ drop' <<<"$c" && ok "live: ends in a counted drop" || no "no live drop"
nft list table inet marker_canary >/dev/null 2>&1 && ok "canary table survived (no flush ruleset)" || no "CANARY WIPED — the migration reloaded the whole ruleset"
nft -c -f "$T" >/dev/null && ok "conf passes nft -c" || no "conf fails nft -c"
from_boot="$(boot_block 10.42.0.0/16 "")"; from_conf="$(fwd_block "$T")"
[[ -n "$from_boot" && "$from_boot" == "$from_conf" ]] && ok "conf block identical to bootstrap.sh" || { no "differs from bootstrap.sh"; diff <(echo "$from_boot") <(echo "$from_conf") || true; }
[[ $(grep -c '^  chain forward {' "$T") -eq 1 ]] && ok "conf declares the chain once" || no "duplicate forward chain"

echo "== Test 2: re-run is a no-op =="
B=$(sha256sum "$T" | awk '{print $1}')
out="$(run_migration "$T")"
grep -q "nothing to do" <<<"$out" && ok "re-run says nothing to do" || no "re-run did work: $out"
[[ "$B" == "$(sha256sum "$T" | awk '{print $1}')" ]] && ok "conf unchanged" || no "conf changed on re-run"

echo "== Test 3: conf restricted, the kernel lost it =="
nft flush chain inet filter forward; nft add rule inet filter forward ct state established,related accept
run_migration "$T" >/dev/null
public_ports_live "$(live_fwd)" && ok "live chain restored" || no "live chain not restored"
[[ "$B" == "$(sha256sum "$T" | awk '{print $1}')" ]] && ok "conf not edited again" || no "conf edited twice"

echo "== Test 4: dual-stack node =="
D="$WORK/dual.conf"; old_conf "fd42:42::/56" > "$D"; load_live "$D"
run_migration "$D" >/dev/null
grep -qF 'ip6 saddr fd42:42::/56 accept' <<<"$(live_fwd)" && ok "live: IPv6 pod CIDR accepted" || no "no live v6 pod rule"
from_boot="$(boot_block 10.42.0.0/16 "fd42:42::/56")"; from_conf="$(fwd_block "$D")"
[[ "$from_boot" == "$from_conf" ]] && ok "dual-stack block identical to bootstrap.sh" || { no "dual-stack differs"; diff <(echo "$from_boot") <(echo "$from_conf") || true; }
nft -c -f "$D" >/dev/null && ok "dual-stack conf passes nft -c" || no "dual-stack conf fails nft -c"

echo "== Test 5: no pod-CIDR rule → refused, live untouched =="
N="$WORK/nopod.conf"; old_conf "" | grep -v '10.42.0.0/16' > "$N"; load_live "$N"
before="$(live_fwd)"
rc=0; out="$(run_migration "$N" 2>&1)" || rc=$?
[[ $rc -ne 0 ]] && grep -q 'cannot tell which addresses are pods' <<<"$out" && ok "exit $rc with a reason" || no "rc=$rc: $out"
[[ "$before" == "$(live_fwd)" ]] && ok "live chain untouched" || no "live chain changed"

echo "== Test 6: no conf → skipped =="
out="$(run_migration "$WORK/absent.conf")"
grep -q 'skipping' <<<"$out" && ok "skipped" || no "did not skip: $out"

echo "== Test 7: packets through a DNAT =="
if ! ip netns add fwd-client 2>/dev/null; then
  echo "  SKIP: no network namespaces here (run the container --privileged for the packet test)"
else
  ip netns add fwd-pod
  echo 1 > /proc/sys/net/ipv4/ip_forward
  ip link add fwd-c0 type veth peer name fwd-c1; ip link set fwd-c1 netns fwd-client
  ip link add fwd-p0 type veth peer name fwd-p1; ip link set fwd-p1 netns fwd-pod
  ip addr add 198.51.100.1/24 dev fwd-c0; ip link set fwd-c0 up
  ip addr add 10.42.0.1/24 dev fwd-p0; ip link set fwd-p0 up
  ip netns exec fwd-client sh -c 'for a in 10 20 30; do ip addr add 198.51.100.$a/24 dev fwd-c1; done; ip link set fwd-c1 up; ip link set lo up; ip route add 10.42.0.0/16 via 198.51.100.1'
  ip netns exec fwd-pod sh -c 'ip addr add 10.42.0.5/24 dev fwd-p1; ip link set fwd-p1 up; ip link set lo up; ip route add default via 10.42.0.1'
  for port in 443 8080 25; do ip netns exec fwd-pod socat -T2 TCP-LISTEN:$port,fork,reuseaddr SYSTEM:'echo ok' >/dev/null 2>&1 & done
  ip netns exec fwd-client socat -T2 TCP-LISTEN:9999,fork,reuseaddr SYSTEM:'echo ok' >/dev/null 2>&1 &
  sleep 1
  P="$WORK/pkt.conf"; old_conf "" > "$P"; load_live "$P"; run_migration "$P" >/dev/null
  nft add element inet filter trusted_ranges_v4 '{ 198.51.100.20 }'
  nft add element inet filter blacklist_v4 '{ 198.51.100.30 }'
  nft -f - <<'NAT'
table ip natprobe {
  chain prerouting {
    type nat hook prerouting priority dstnat;
    ip daddr 198.51.100.1 tcp dport 443 dnat to 10.42.0.5:443
    ip daddr 198.51.100.1 tcp dport 30080 dnat to 10.42.0.5:8080
    ip daddr 198.51.100.1 tcp dport 30025 dnat to 10.42.0.5:25
  }
}
NAT
  try() { local r; r=$(ip netns exec "$1" socat -T2 - TCP:"$3":"$4",bind="$2",connect-timeout=2 </dev/null 2>/dev/null || true); [[ "$r" == ok ]] && echo open || echo closed; }
  expect() { local got; got="$(try "$2" "$3" "$4" "$5")"; [[ "$got" == "$6" ]] && ok "$1 ($got)" || no "$1: $got, want $6"; }
  expect "internet → hostPort 443"                         fwd-client 198.51.100.10 198.51.100.1 443   open
  expect "internet → NodePort"                             fwd-client 198.51.100.10 198.51.100.1 30080 closed
  expect "internet → NodePort onto a pod's port 25"        fwd-client 198.51.100.10 198.51.100.1 30025 closed
  expect "internet → pod address, routed"                  fwd-client 198.51.100.10 10.42.0.5    8080  closed
  expect "trusted range → NodePort"                        fwd-client 198.51.100.20 198.51.100.1 30080 open
  expect "blacklisted source → hostPort 443"               fwd-client 198.51.100.30 198.51.100.1 443   closed
  expect "pod → internet"                                  fwd-pod    10.42.0.5    198.51.100.10 9999  open
  nft add element inet filter tenant_ports_tcp '{ 30080 }'
  expect "internet → tenant port in tenant_ports_tcp"      fwd-client 198.51.100.10 198.51.100.1 30080 open
fi

echo
echo "test-host-migration-forward-chain: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
