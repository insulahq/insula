#!/usr/bin/env bash
# Clean-room test for 2026.12.3/0001-ipv6-fragment-guard.sh (CVE-2026-139281).
# Needs nftables, python3, iproute2 and NET_ADMIN + NET_RAW (root in a container
# with --cap-add=NET_ADMIN): the migration applies to the LIVE ruleset, so the
# test loads a ruleset into the kernel and inspects the live result.
#
# Asserts:
#   1. on a node without the guard, the chain is persisted in front of the input
#      chain and loaded live at prerouting -450, without a `flush ruleset`
#      (a canary table survives);
#   2. a re-run is a no-op;
#   3. conf carries the chain but the kernel lost it → live is restored;
#   4. a hand-made chain of the same name with another priority is replaced;
#      a conf that fails `nft -c`, or that has its own frag_guard, is not
#      saved and the run fails, but the live guard is loaded first;
#   5. no /etc/nftables.conf → skipped;
#   6. the chain block is the one bootstrap.sh renders;
#   7. packets, over loopback with a 1280 MTU: a fragmented UDP datagram still
#      arrives, one with a Hop-by-Hop header in front of its Fragment header is
#      dropped and counted, and an unfragmented one with that header arrives;
#   8. hand-built first fragments behind Destination Options, Routing, AH and
#      a mixed chain are dropped; Fragment-first and unfragmented ones are not.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$HERE/platform/host-migrations/2026.12.3/0001-ipv6-fragment-guard.sh"
BOOTSTRAP="$HERE/scripts/bootstrap.sh"
pass=0; fail=0
ok(){ echo "  ok: $*"; pass=$((pass+1)); }
no(){ echo "  FAIL: $*"; fail=$((fail+1)); }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"; nft flush ruleset 2>/dev/null || true' EXIT

# The input chain as an install without the guard renders it (abridged).
old_conf() {
cat <<'NFT'
#!/usr/sbin/nft -f

flush ruleset

table inet filter {
  set tenant_ports_udp {
    type inet_service
    flags interval
  }

  chain input {
    type filter hook input priority filter; policy drop;

    iif "lo" accept
    ct state established,related accept
    ip6 nexthdr icmpv6 accept
    tcp dport 22 accept
    udp dport @tenant_ports_udp accept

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
live_chain() { nft list chain inet filter frag_guard 2>/dev/null; }
RULE_RE='ip6 nexthdr != (44|ipv6-frag) exthdr frag exists counter packets [0-9]+ bytes [0-9]+ drop'
rule_count() { local c; c="$(live_chain || true)"; grep -cE "$RULE_RE" <<<"$c" || true; }

echo "== Test 1: guard added to live + persisted to conf =="
T="$WORK/nftables.conf"; old_conf > "$T"; load_live "$T"
out="$(run_migration "$T")"; echo "$out" | sed 's/^/    /'
c="$(live_chain || true)"
grep -qF 'type filter hook prerouting priority -450; policy accept;' <<<"$c" && ok "live: chain hooked at prerouting -450" || no "live hook missing: $c"
[[ "$(rule_count)" -eq 1 ]] && ok "live: one drop rule" || no "live drop rule count $(rule_count)"
nft list table inet marker_canary >/dev/null 2>&1 && ok "canary table survived (no flush ruleset)" || no "CANARY WIPED — the migration reloaded the whole ruleset"
nft -c -f "$T" >/dev/null && ok "conf passes nft -c" || no "conf fails nft -c"
g=$(grep -n '^  chain frag_guard {' "$T" | cut -d: -f1); i=$(grep -n '^  chain input {' "$T" | cut -d: -f1)
[[ -n "$g" && -n "$i" && "$g" -lt "$i" ]] && ok "conf: guard chain sits in front of the input chain" || no "conf order guard=$g input=$i"

echo "== Test 2: re-run is a no-op =="
B=$(sha256sum "$T" | awk '{print $1}')
out="$(run_migration "$T")"
grep -q "nothing to do" <<<"$out" && ok "re-run says nothing to do" || no "re-run did work"
[[ "$B" == "$(sha256sum "$T" | awk '{print $1}')" ]] && ok "conf unchanged" || no "conf changed on re-run"
[[ "$(rule_count)" -eq 1 ]] && ok "still exactly one live rule" || no "live rule count $(rule_count)"

echo "== Test 3: conf has the chain, the kernel lost it =="
nft flush chain inet filter frag_guard; nft delete chain inet filter frag_guard
run_migration "$T" >/dev/null
[[ "$(rule_count)" -eq 1 ]] && ok "live chain restored" || no "live chain not restored"
[[ "$B" == "$(sha256sum "$T" | awk '{print $1}')" ]] && ok "conf not edited again" || no "conf edited twice"
[[ $(grep -c '^  chain frag_guard {' "$T") -eq 1 ]] && ok "conf declares the chain once" || no "duplicate chain in conf"

echo "== Test 4: a same-name chain with another priority is replaced =="
nft flush chain inet filter frag_guard; nft delete chain inet filter frag_guard
nft add chain inet filter frag_guard '{ type filter hook prerouting priority 0; policy accept; }'
# Capture first: `| grep -q` under pipefail turns the writer's SIGPIPE into a failure.
out="$(run_migration "$T")"
grep -q 'replaced' <<<"$out" && ok "reported the replacement" || no "no replacement reported"
c="$(live_chain || true)"
grep -qF 'priority -450;' <<<"$c" && [[ "$(rule_count)" -eq 1 ]] && ok "rebuilt at -450 with its rule" || no "not rebuilt: $c"

echo "== Test 4b: a conf that will not validate still gets the live guard =="
nft flush chain inet filter frag_guard; nft delete chain inet filter frag_guard
U="$WORK/unvalidated.conf"; old_conf > "$U"; echo 'include "/nonexistent/insula-test.conf"' >> "$U"
rc=0; out="$(run_migration "$U" 2>&1)" || rc=$?
[[ $rc -ne 0 ]] && grep -q 'failed .nft -c. validation' <<<"$out" && ok "exit $rc, says the file was not saved" || no "rc=$rc: $out"
[[ "$(rule_count)" -eq 1 ]] && ok "live guard loaded anyway" || no "no live guard"
grep -q 'chain frag_guard' "$U" && no "unvalidated conf was edited" || ok "unvalidated conf left alone"

echo "== Test 4c: a conf whose frag_guard differs is reported, live guard loaded =="
nft flush chain inet filter frag_guard; nft delete chain inet filter frag_guard
D="$WORK/differs.conf"; sed 's/priority -450; policy accept;/priority 0; policy accept;/' "$T" > "$D"
rc=0; out="$(run_migration "$D" 2>&1)" || rc=$?
[[ $rc -ne 0 ]] && grep -q 'differs from the guard' <<<"$out" && ok "exit $rc, names the mismatch" || no "rc=$rc: $out"
[[ "$(rule_count)" -eq 1 ]] && ok "live guard loaded anyway" || no "no live guard"

echo "== Test 5: no conf → skipped =="
out="$(run_migration "$WORK/absent.conf")"
grep -q 'skipping' <<<"$out" && ok "skipped" || no "did not skip: $out"

echo "== Test 6: the block is the one bootstrap.sh renders =="
from_boot="$(awk '/^  # IPv6 fragment guard \(CVE-2026-139281\)/ {on=1} on {print} on && /^  }$/ {exit}' "$BOOTSTRAP")"
from_conf="$(awk '/^  # IPv6 fragment guard \(CVE-2026-139281\)/ {on=1} on {print} on && /^  }$/ {exit}' "$T")"
[[ -n "$from_boot" && "$from_boot" == "$from_conf" ]] && ok "identical to bootstrap.sh" || { no "differs from bootstrap.sh"; diff <(echo "$from_boot") <(echo "$from_conf") || true; }

echo "== Test 7: packets over loopback (MTU 1280) =="
ip link set lo mtu 1280
counter() { live_chain | grep -oE 'counter packets [0-9]+' | awk '{print $3}'; }
before=$(counter)
probe() { # $1 = payload bytes, $2 = hbh|plain → prints "arrived" or "lost"
  python3 - "$1" "$2" <<'PY'
import socket, sys
size, mode = int(sys.argv[1]), sys.argv[2]
rx = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM); rx.bind(('::1', 0)); rx.settimeout(1.5)
tx = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
if mode == 'hbh':
    # Hop-by-Hop header, 8 bytes: next header (kernel fills it), length 0, PadN of 4.
    tx.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_HOPOPTS, bytes([0, 0, 1, 4, 0, 0, 0, 0]))
tx.sendto(b'x' * size, rx.getsockname()[:2])
try:
    data = rx.recv(65535); print('arrived' if len(data) == size else 'short')
except socket.timeout:
    print('lost')
PY
}
[[ "$(probe 3000 plain)" == arrived ]] && ok "a fragmented datagram arrives" || no "plain fragmented datagram lost"
[[ "$(probe 3000 hbh)" == lost ]] && ok "a fragmented datagram with Hop-by-Hop in front is dropped" || no "Hop-by-Hop fragments got through"
after=$(counter)
(( after - before >= 3 )) && ok "the guard counted its fragments ($before → $after)" || no "counter $before → $after"
[[ "$(probe 500 hbh)" == arrived ]] && ok "an unfragmented datagram with Hop-by-Hop arrives" || no "unfragmented Hop-by-Hop lost"
[[ "$(counter)" == "$after" ]] && ok "and is not counted" || no "counter moved for an unfragmented packet"

echo "== Test 8: extension-header shapes (hand-built, short chains only) =="
# One first fragment per shape, sent raw over loopback; the guard's counter
# must move by one for every shape with an extension header in front of the
# Fragment header, and stay put for the others. The chains are a few dozen
# bytes: this checks what the rule matches, not the kernel bug itself.
shape() { # $1 = shape name → prints the counter delta
  local b; b=$(counter)
  python3 - "$1" <<'PY'
import socket, struct, sys
HBH, DST, RT, FRAG, AH, UDP = 0, 60, 43, 44, 51, 17
def opts(nh):  return bytes([nh, 0, 1, 4, 0, 0, 0, 0])               # PadN, 8 bytes
def srh(nh):   return bytes([nh, 2, 4, 0, 0, 0, 0, 0]) + bytes(15) + b'\x01'  # SRH, one segment (::1)
def ah(nh):    return bytes([nh, 4, 0, 0]) + struct.pack('!II', 0x100, 1) + bytes(12)
def frag(nh):  return bytes([nh, 0]) + struct.pack('!HI', 0x0001, 0x4c53)   # offset 0, more fragments
build = {'hbh': opts, 'dst': opts, 'rt': srh, 'ah': ah, 'frag': frag}
code = {'hbh': HBH, 'dst': DST, 'rt': RT, 'ah': AH, 'frag': FRAG}
chains = {
    'dst-frag':         ['dst', 'frag'],
    'rt-frag':          ['rt', 'frag'],
    'ah-frag':          ['ah', 'frag'],
    'hbh-dst-rt-frag':  ['hbh', 'dst', 'rt', 'frag'],
    'frag-dst':         ['frag', 'dst'],       # Fragment header first: not guarded
    'hbh-dst':          ['hbh', 'dst'],        # not a fragment: not guarded
}[sys.argv[1]]
body = struct.pack('!HHHH', 40000, 40001, 8 + 64, 0) + b'g' * 64       # UDP header + data
for i in reversed(range(len(chains))):
    nh = code[chains[i + 1]] if i + 1 < len(chains) else UDP
    body = build[chains[i]](nh) + body
loop = socket.inet_pton(socket.AF_INET6, '::1')
pkt = struct.pack('!IHBB', 6 << 28, len(body), code[chains[0]], 64) + loop + loop + body
# Written onto lo as a frame, so it takes the receive path a packet off the
# wire takes. Sent from an IPv6 socket instead, it would meet conntrack's
# OUTPUT-side reassembly, which holds a lone first fragment back.
tx = socket.socket(socket.AF_PACKET, socket.SOCK_RAW)
tx.bind(('lo', 0))
tx.send(bytes(12) + b'\x86\xdd' + pkt)
PY
  echo $(( $(counter) - b ))
}
for s in dst-frag rt-frag ah-frag hbh-dst-rt-frag; do
  [[ "$(shape "$s")" -eq 1 ]] && ok "$s: dropped" || no "$s: not dropped"
done
for s in frag-dst hbh-dst; do
  [[ "$(shape "$s")" -eq 0 ]] && ok "$s: let through" || no "$s: dropped"
done

echo
echo "pass=$pass fail=$fail"
(( fail == 0 ))
