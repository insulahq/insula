#!/usr/bin/env bash
# join-node.sh — join this host to an Insula cluster. The admin panel's join
# command (Security → Network trust → Pending peers → Get bootstrap command) is
# one line that downloads this file, checks its SHA-256 and runs it:
#
#   bash join-node.sh --release <version> --join-as <server|worker> --server <ip> \
#        [--token <token>] [--repo <owner/repo> | --release-base <https-url>] \
#        [--cli-sha256-amd64 <hex> --cli-sha256-arm64 <hex>] \
#        [--check-dns <host:port>]... [<more insula bootstrap flags>]
#
# As root on the NEW node, whose pre-enrolment must exist. It
#   1. downloads the insula CLI of --release — the cluster's own release, since
#      bootstrap pins k3s per release — and its signature from GitHub, or from
#      the cluster's release mirror (--release-base);
#   2. verifies the signature against the release key below and, when the
#      release names it, the CLI's SHA-256; installs the CLI to /usr/local/bin
#      only when both match;
#   3. runs `insula bootstrap --join-as … --server … --token …` plus any further
#      flags. Without --token it asks for the token (hidden input): for a server,
#      the one in /var/lib/rancher/k3s/server/node-token on any existing server.
# Before all of that, every --check-dns endpoint (the cluster's DNS server APIs)
# must accept a TCP connection from this host. The platform writes DNS from
# whichever server runs its API, so a host that cannot reach them makes those
# writes fail. If one does not answer, it says so and asks whether to go on
# (without a terminal it warns and goes on). Nothing is installed before that.
#
# The panel's line checks this file's SHA-256 before running it, so the key below
# is one the cluster vouches for, not whatever GitHub serves next to the binary.
# It must equal platform/cosign.pub (join-script.test.ts asserts it).
set -euo pipefail

RELEASE_KEY='-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEgpnmvll+UUxL+WXlHXtF4blbmK1T
2KYM0pZapVJy/NexTvGvRLP6J5m0oTyzMfeV2shGPN9VhdeZshKPva8FGg==
-----END PUBLIC KEY-----'

BIN_DIR="${JOIN_NODE_BIN_DIR:-/usr/local/bin}"

say() { printf '%s\n' "$*" >&2; }
die() { say "join-node: $*"; exit 1; }

usage() {
  sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'
}

release="" role="" server="" repo="insulahq/insula" repo_given="" release_base="" token="${INSULA_JOIN_TOKEN:-}"
cli_sha256_amd64="" cli_sha256_arm64=""
extra=() check_dns=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release|--join-as|--server|--token|--repo|--release-base|--cli-sha256-amd64|--cli-sha256-arm64)
      [[ $# -ge 2 ]] || die "$1 needs a value"
      case "$1" in
        --release) release="$2" ;;
        --join-as) role="$2" ;;
        --server) server="$2" ;;
        --token) token="$2" ;;
        --repo) repo="$2"; repo_given=1 ;;
        --release-base) release_base="${2%/}" ;;
        --cli-sha256-amd64) cli_sha256_amd64="$2" ;;
        --cli-sha256-arm64) cli_sha256_arm64="$2" ;;
      esac
      shift 2
      ;;
    --check-dns)
      [[ $# -ge 2 ]] || die "$1 needs a value"
      check_dns+=("$2")
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) extra+=("$1"); shift ;;
  esac
done

[[ "$release" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "--release <version> is required (the cluster's release, e.g. 2026.10.17)"
[[ "$role" == server || "$role" == worker ]] || die "--join-as must be server or worker"
[[ "$server" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "--server must be the IPv4 address of an existing server"
[[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+$ && "${repo#*/}" != . && "${repo#*/}" != .. ]] \
  || die "--repo must be <owner>/<repo>"
if [[ -n "$release_base" ]]; then
  [[ -z "$repo_given" ]] || die "give --repo or --release-base, not both"
  # The panel validates what it saves (https, no credentials, query or fragment,
  # no loopback host); this only refuses what is not such a URL at all, so every
  # base the panel accepts works here. An IPv6 host comes bracketed.
  base_re='^https://[^[:space:]/?#@]+(/[^[:space:]?#]*)?$'
  [[ "$release_base" =~ $base_re ]] \
    || die "--release-base must be the https:// URL of the release mirror, not '$release_base'"
fi
for sha in "$cli_sha256_amd64" "$cli_sha256_arm64"; do
  [[ -z "$sha" || "$sha" =~ ^[0-9a-f]{64}$ ]] || die "--cli-sha256-<arch> must be a SHA-256 (64 lowercase hex)"
done
[[ -z "$cli_sha256_amd64" && -z "$cli_sha256_arm64" ]] || [[ -n "$cli_sha256_amd64" && -n "$cli_sha256_arm64" ]] \
  || die "give --cli-sha256-amd64 and --cli-sha256-arm64 together"
[[ "$(id -u)" -eq 0 ]] || die "run this as root (sudo -i), then run the same command again"
for tool in curl openssl base64 install sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is needed on this host — install it, then run the same command again"
done

case "$(uname -m)" in
  x86_64|amd64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) die "no insula CLI is released for $(uname -m)" ;;
esac

# host:port, host = hostname | IPv4 | [IPv6]. Same shape the panel emits.
check_dns_re='^([A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\]):([0-9]{1,5})$'
for ep in ${check_dns[@]+"${check_dns[@]}"}; do
  [[ "$ep" =~ $check_dns_re ]] && (( 10#${BASH_REMATCH[2]} >= 1 && 10#${BASH_REMATCH[2]} <= 65535 )) \
    || die "--check-dns must be <host>:<port> (an IPv6 host in brackets), not '$ep'"
done

# A TCP connect, twice: a mesh VPN that sets connections up on demand can
# swallow the first attempt while it connects.
reachable() {
  local host="${1#[}" port="$2" try
  host="${host%]}"
  for try in 1 2; do
    timeout 8 bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$host" "$port" 2>/dev/null && return 0
  done
  return 1
}

if [[ ${#check_dns[@]} -gt 0 ]]; then
  if ! command -v timeout >/dev/null 2>&1; then
    say "join-node: 'timeout' is missing, so the DNS server API could not be checked from this host."
  else
    unreachable=()
    for ep in "${check_dns[@]}"; do
      say "Checking that this host reaches the DNS server API at ${ep} ..."
      reachable "${ep%:*}" "${ep##*:}" || unreachable+=("$ep")
    done
    if [[ ${#unreachable[@]} -gt 0 ]]; then
      say ""
      say "WARNING: this host cannot reach the DNS server API at: ${unreachable[*]}"
      say "  The platform makes DNS changes from whichever server runs its API. On this host they"
      say "  would fail. If that API sits behind a mesh VPN (NetBird, Tailscale, WireGuard), check it"
      say "  is connected, not just installed: e.g. 'netbird status' should list the DNS servers as"
      say "  Connected. Then run this command again."
      if [[ -t 0 ]]; then
        read -rp "Join anyway? [y/N] " answer || answer=""
        [[ "$answer" == [yY] || "$answer" == [yY][eE][sS] ]] || die "stopped before installing anything."
      else
        say "  (no terminal to ask — going on)"
      fi
      say ""
    fi
  fi
fi

if [[ -z "$token" ]]; then
  [[ "$role" == server ]] && say "The server join token is in /var/lib/rancher/k3s/server/node-token on any existing server."
  read -rsp 'Paste the join token, then press Enter: ' token || [[ -n "$token" ]] \
    || die "no token given (run this in a terminal, or pass --token)"
  say ""
  [[ -n "$token" ]] || die "no token given"
fi

# /var/tmp, not a tmpfs /tmp: the CLI is large, and RAM is scarce on a small node.
work="$(mktemp -d "${TMPDIR:-/var/tmp}/join-node.XXXXXX")"
trap 'rm -rf "$work"' EXIT
cd "$work"

if [[ -n "$release_base" ]]; then
  base="${release_base}/v${release}" from="$release_base"
else
  base="https://github.com/${repo}/releases/download/v${release}" from="github.com/${repo}"
fi
say "Downloading the insula CLI ${release} (linux-${arch}) and its signature from ${from} ..."
fetch() { curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 900 -o "$1" "$2" || die "downloading $2 failed"; }
fetch insula "${base}/insula-linux-${arch}"
fetch insula.sig "${base}/insula-linux-${arch}.sig"

printf '%s\n' "$RELEASE_KEY" > cosign.pub
base64 -d insula.sig > insula.sig.der 2>/dev/null || die "the downloaded signature is not valid base64. Nothing was installed or run."
if ! openssl dgst -sha256 -verify cosign.pub -signature insula.sig.der insula >&2; then
  die "signature verification FAILED: the download is not what was released. Nothing was installed or run."
fi
# A signature says the release key signed it, not which release it is: the
# release's signed manifest names its binary, and the panel passed that hash on.
want_sha="cli_sha256_${arch}"
checked="signature verified"
if [[ -n "${!want_sha}" ]]; then
  got_sha="$(sha256sum insula)" && got_sha="${got_sha%% *}"
  [[ "$got_sha" == "${!want_sha}" ]] \
    || die "the download is signed, but it is not the insula CLI release ${release} names. Nothing was installed or run."
  checked="signature and checksum verified"
fi
install -m 0755 insula "${BIN_DIR}/insula"
say "Installed ${BIN_DIR}/insula (${checked}). Joining the cluster as a ${role} through ${server} ..."

# exec skips the EXIT trap: clean up first.
cd /
rm -rf "$work"
trap - EXIT
exec "${BIN_DIR}/insula" bootstrap --join-as "$role" --server "$server" --token "$token" ${extra[@]+"${extra[@]}"}
