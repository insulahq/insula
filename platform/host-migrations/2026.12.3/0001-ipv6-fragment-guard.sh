#!/usr/bin/env bash
# description: drop IPv6 fragments with an extension header in front of the Fragment header, before conntrack reassembles them (CVE-2026-139281)
# idempotent: no-op once /etc/nftables.conf declares the frag_guard chain AND the live
#   inet filter table carries it, hooked at prerouting -450 with its drop rule. A
#   partially-applied node (file written, live add failed) redoes the idempotent work.
# allow-paths: /etc/nftables.conf
# blocks-on-failure: no     # ADR-056: adds a drop chain; nothing later depends on it
# phase: before-services    # ADR-064: needs nothing from the new release
set -euo pipefail
#
# CVE-2026-139281: IPv6 conntrack reassembly (nf_defrag_ipv6, prerouting priority
# -400) kept the offset of the header in front of the Fragment header in a u8. An
# extension-header chain that pushes it past byte 255 wraps it: conntrack then
# tracks a different transport header from the one local delivery uses, so a
# packet can ride an established flow to a port the input chain keeps closed.
# Debian and Ubuntu kernels carry the bug until their next kernel update.
#
# The guard drops, before reassembly, every IPv6 fragment whose Fragment header is
# not the first extension header. When it is first, the offset is the IPv6
# header's own Next Header field (byte 6) and cannot wrap. Real fragments almost
# always put it first; one behind Hop-by-Hop, Destination Options or Routing
# headers is rare, and most networks drop such packets anyway.
#
# The chain block below is byte-for-byte the one bootstrap.sh renders into
# /etc/nftables.conf (scripts/test-host-migration-ipv6-frag-guard.sh asserts it).

CONF=/etc/nftables.conf
CHAIN=frag_guard
HOOK='type filter hook prerouting priority -450; policy accept;'
RULE='ip6 nexthdr != 44 exthdr frag exists counter drop'
# nft lists the rule with its counter values and names protocol 44 when
# /etc/protocols has it. Priorities within 10 of a named one print by name, so
# allow that form should a future nft name this one too.
LIVE_RULE_RE='ip6 nexthdr != (44|ipv6-frag) exthdr frag exists counter packets [0-9]+ bytes [0-9]+ drop'
LIVE_HOOK_RE='type filter hook prerouting priority (-450|raw - 150); policy accept;'

BLOCK='  # IPv6 fragment guard (CVE-2026-139281). Conntrack reassembles IPv6 fragments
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
'

if [[ ! -f "$CONF" ]]; then
  echo "host-migration: $CONF absent — node not on the standard nft firewall; skipping."
  exit 0
fi

conf_names_chain() { grep -qE "^[[:space:]]*chain ${CHAIN} \\{" "$CONF"; }
conf_complete() {
  conf_names_chain && grep -qF "$HOOK" "$CONF" && grep -qxF "    $RULE" "$CONF"
}
# Capture, then match: `nft list | grep -q` under pipefail can report nft's
# SIGPIPE as a failure on a large ruleset.
live_chain() { nft list chain inet filter "$CHAIN" 2>/dev/null; }
live_complete() {
  local c
  c="$(live_chain)" || return 1
  grep -qE "$LIVE_HOOK_RE" <<<"$c" && grep -qE "$LIVE_RULE_RE" <<<"$c"
}

if conf_complete && live_complete; then
  echo "host-migration: IPv6 fragment guard already in config + kernel; nothing to do."
  exit 0
fi

if ! nft list table inet filter >/dev/null 2>&1; then
  echo "host-migration: no live 'inet filter' table — nftables not loaded on this node?" >&2
  exit 1
fi

# ── 1. Load into the running kernel first: one chain, one rule, no reload ─────
# The live guard is the mitigation, so a problem with the file below must not
# hold it back. Never `nft -f $CONF` here: it starts with `flush ruleset` and
# would wipe Calico's and kube-proxy's tables on a running node.
if ! live_complete; then
  # A chain of this name with another hook, priority or rule is a leftover of
  # a hand edit: rebuild it from scratch.
  if live_chain >/dev/null; then
    nft flush chain inet filter "$CHAIN"
    nft delete chain inet filter "$CHAIN"
    echo "host-migration: replaced a '$CHAIN' chain that did not match the guard"
  fi
  nft add chain inet filter "$CHAIN" "{ $HOOK }"
  # shellcheck disable=SC2086  # RULE is a rule expression: word splitting intended
  nft add rule inet filter "$CHAIN" $RULE
  if ! live_complete; then
    echo "host-migration: FAILED to load the IPv6 fragment guard into the live ruleset." >&2
    exit 1
  fi
  echo "host-migration: IPv6 fragment guard loaded into the live ruleset"
fi

# ── 2. Persist into /etc/nftables.conf, in front of the input chain ───────────
if ! conf_complete; then
  if conf_names_chain; then
    echo "host-migration: $CONF has a '$CHAIN' chain that differs from the guard; the live guard is" >&2
    echo "  in place, but the next boot loads the file's version. Edit the chain to match bootstrap.sh." >&2
    exit 1
  fi
  anchor="$(awk '/^[[:space:]]*chain input \{/ { print NR; exit }' "$CONF")"
  if [[ -z "$anchor" ]]; then
    echo "host-migration: no 'chain input {' in $CONF to anchor on; the live guard is in place," >&2
    echo "  but the next boot drops it. Inspect the firewall file manually." >&2
    exit 1
  fi
  tmp="$(mktemp "${CONF}.tmp.XXXXXX")"
  trap 'rm -f "$tmp"' EXIT
  {
    head -n "$((anchor - 1))" "$CONF"
    printf '%s\n' "$BLOCK"
    tail -n +"$anchor" "$CONF"
  } > "$tmp"
  # Check-only: never touches the live ruleset.
  if ! nft -c -f "$tmp" >/dev/null 2>&1; then
    echo "host-migration: $CONF with the guard failed 'nft -c' validation — not saving. The live" >&2
    echo "  guard is in place until the next boot." >&2
    nft -c -f "$tmp" >&2 || true
    exit 1
  fi
  chmod --reference="$CONF" "$tmp"
  mv -f "$tmp" "$CONF"
  if command -v restorecon >/dev/null 2>&1; then restorecon "$CONF" 2>/dev/null || true; fi
  echo "host-migration: added the IPv6 fragment guard chain to $CONF"
fi

echo "host-migration 0001-ipv6-fragment-guard: done."
