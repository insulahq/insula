#!/usr/bin/env bash
# test-bootstrap-os-matrix.sh — DinD harness that runs `bootstrap.sh
# --dry-run` inside disposable Docker containers across the supported
# Tier-1 + Tier-2 OS matrix and confirms the rejected ones abort.
#
# What this catches:
#   - check_os classification regressions (new release shipped in
#     /etc/os-release breaking the version parse)
#   - install_packages_apt / install_packages_dnf package-name drift
#     (e.g. EPEL renames a package, Debian drops one we relied on)
#   - shell-syntax bugs in the Phase-1 path on any specific distro
#
# What this does NOT catch:
#   - Anything past Phase 1 (firewall, k3s, Calico, Helm, Flux) —
#     containers don't have systemd, can't apply nft, can't run k3s
#   - Kernel-version-specific behaviour (Longhorn iSCSI, WG module)
#   - Cross-node networking
#
# Use the local Hetzner staging cluster + scripts/integration-staging.sh
# for end-to-end coverage.

set -euo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)

# Tier-1 + Tier-2 — must succeed.
TIER_OK=(
  "debian:12"
  "debian:13"
  "ubuntu:22.04"
  "ubuntu:24.04"
  "rockylinux:9"
  "almalinux:9"
  "amazonlinux:2023"
)

# Rejected — bootstrap.sh::check_os MUST abort with a clear error.
# amazonlinux:2 is rejected because AL2 EOLs and check_os
# requires VERSION_ID=2023.
TIER_REJECT=(
  "ubuntu:20.04"
  "alpine:3.20"
  "centos:7"
  "amazonlinux:2"
)

# Common dry-run args — a first-server CREATE (no --join-as: that flag is for
# joining an existing cluster only). Domain/email values are placeholders —
# dry-run exits before they're validated against ACME/DNS.
#
# --allow-source exercises Phase 1 trust-seed validation (regex + python
# ipaddress). Includes IPv4 single, IPv4 CIDR, comma-tolerant form, and
# IPv6 to cover the full parser surface in every supported distro. If
# any token fails validation, parse_args errors out before --dry-run
# returns, which surfaces as a non-zero exit on the matrix run.
DRY_BASE=(
  --dry-run
  --domain test.invalid
  --acme-email t@t.invalid
)
DRY_ARGS=(
  "${DRY_BASE[@]}"
  --allow-source 198.51.100.7
  --allow-source 10.0.0.0/16
  --allow-source fd00::/8
  --allow-source 2001:db8::1
)

# CentOS 8 stock image: removed from Docker Hub after EOL. We assert
# that bootstrap rejects classic CentOS via the centos:7 case; that's
# enough to prove the EOL guard. (CentOS Stream 9 is a separate test
# we'll add when an ID=centos NAME="CentOS Stream" image is available
# on Docker Hub — quay.io/centos/centos:stream9 works but adds registry
# auth complexity. Skipped for now.)

# bootstrap.sh's preflight refuses to start without curl and openssl, and the
# README's install steps expect both on the host. The minimal container images
# often lack them (Debian, Ubuntu: no curl; Amazon Linux 2023: no openssl), so
# supported images get whichever is missing before the run.
# shellcheck disable=SC2016  # expands inside the container, not here
PREP='m=; command -v curl >/dev/null 2>&1 || m=curl; command -v openssl >/dev/null 2>&1 || m="$m openssl"
if [ -n "$m" ]; then
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $m ca-certificates >/dev/null
  else
    command -v curl >/dev/null 2>&1 || m="${m/curl/curl-minimal}"; dnf install -y -q $m >/dev/null
  fi || { echo "could not install:$m" >&2; exit 1; }
fi'

# run_dry <image> ok|reject
#   ok      the supported path: missing tools installed, every argument parsed
#   reject  check_os must abort. Without --allow-source: its validation needs
#           python3, which these images lack, and would fail first.
run_dry() {
  local img=$1 mode=$2 sh=bash cmd cid rc=0
  if [[ "$mode" == ok ]]; then
    cmd="$PREP
/repo/scripts/bootstrap.sh ${DRY_ARGS[*]}"
  else
    cmd="/repo/scripts/bootstrap.sh ${DRY_BASE[*]}"
  fi
  # Alpine has no bash by default — install it via apk so bootstrap.sh
  # can actually launch and reach check_os. Without this the docker run
  # itself fails with "bash: not found" and we can't tell whether the
  # test caught the unsupported-OS case or just exec'd the wrong shell.
  case "$img" in
    alpine:*) sh="sh"; cmd="apk add --no-cache bash >/dev/null 2>&1 && $cmd" ;;
  esac
  # Copied in, not bind-mounted: `-v` resolves on the DAEMON's filesystem, and a
  # remote or DinD daemon does not have this checkout. scripts/ + platform/ +
  # k8s/ is everything bootstrap.sh reads next to itself.
  cid=$(docker create "$img" "$sh" -c "$cmd") || return 1
  tar -C "$REPO" --transform 's,^,repo/,' -cf - scripts platform k8s | docker cp - "$cid:/" || rc=$?
  if (( rc == 0 )); then docker start -a "$cid" 2>&1 || rc=$?; fi
  docker rm -f "$cid" >/dev/null 2>&1 || true
  return "$rc"
}

PASS=0
FAIL=0
FAILED_IMAGES=()

# One log per image. Removed on exit (tmpfs leftovers pin RAM); a failure
# prints the tail of its log, and KEEP_LOGS=1 keeps the whole directory.
LOG_DIR=$(mktemp -d -t os-matrix.XXXXXX)
trap '[ "${KEEP_LOGS:-0}" = 1 ] || rm -rf "$LOG_DIR"' EXIT

echo "════════════════════════════════════════════════"
echo "  Tier 1 + 2 — must SUCCEED (dry-run exit 0)"
echo "════════════════════════════════════════════════"
for img in "${TIER_OK[@]}"; do
  echo
  echo "── $img ──"
  if run_dry "$img" ok > "$LOG_DIR/${img//[:\/]/_}.log" 2>&1; then
    tail -3 "$LOG_DIR/${img//[:\/]/_}.log" | sed 's/^/    /'
    echo "  ✓ $img"
    PASS=$((PASS + 1))
  else
    rc=$?
    tail -10 "$LOG_DIR/${img//[:\/]/_}.log" | sed 's/^/    /'
    echo "  ✗ $img — exit $rc"
    FAIL=$((FAIL + 1))
    FAILED_IMAGES+=("$img")
  fi
done

echo
echo "════════════════════════════════════════════════"
echo "  Rejected — must FAIL with check_os error"
echo "════════════════════════════════════════════════"
for img in "${TIER_REJECT[@]}"; do
  echo
  echo "── $img ──"
  if run_dry "$img" reject > "$LOG_DIR/${img//[:\/]/_}.log" 2>&1; then
    echo "  ✗ $img should have been rejected but bootstrap returned 0"
    tail -3 "$LOG_DIR/${img//[:\/]/_}.log" | sed 's/^/    /'
    FAIL=$((FAIL + 1))
    FAILED_IMAGES+=("$img (UNEXPECTED PASS)")
  else
    # Confirm the abort came from check_os, not from a failed copy or some
    # other accident.
    if grep -qiE "unsupported|end-of-life|EOL" "$LOG_DIR/${img//[:\/]/_}.log"; then
      grep -iE "unsupported|end-of-life|EOL" "$LOG_DIR/${img//[:\/]/_}.log" | head -2 | sed 's/^/    /'
      echo "  ✓ $img correctly rejected by check_os"
      PASS=$((PASS + 1))
    else
      tail -5 "$LOG_DIR/${img//[:\/]/_}.log" | sed 's/^/    /'
      echo "  ✗ $img exited non-zero but NOT via check_os — investigate"
      FAIL=$((FAIL + 1))
      FAILED_IMAGES+=("$img (wrong-error)")
    fi
  fi
done

echo
echo "════════════════════════════════════════════════"
echo "  reconciler image: no userspace nft binary (regression guard)"
echo "════════════════════════════════════════════════"
# Contract(effective after the libnftnl rewrite):
# the firewall-reconciler image MUST NOT contain any userspace
# `nft` binary. The Go reconciler talks netlink directly via
# github.com/google/nftables — no fork+exec, no nft serialisation,
# no version skew with the host. Reintroducing `nft` in the image
# would also reintroduce the failure class observed twice in 24h:
#
# container nft 1.0.9 segfaulted reading host nft 1.1.3
#               kernel attrs (read-direction skew).
# container nft 1.1.6 wrote attrs that host nft 1.1.3
#               could not parse → host nft segfaulted on every list,
#               broke ssh on the staging cluster.
#
# This guard pulls the reconciler image, scans its filesystem, and
# fails if anything matching "nft" or "nftables" is found in the
# usual binary search paths.

DOCKERFILE=$REPO/images/firewall-reconciler/Dockerfile
echo "  Dockerfile path: $DOCKERFILE"
if grep -qE "(apt-get|apk add|dnf).*\bnftables\b" "$DOCKERFILE"; then
  echo "  ✗ Dockerfile installs the nftables package — REGRESSION; the reconciler is supposed to use libnftnl netlink directly with no userspace nft binary"
  FAIL=$((FAIL + 1))
  FAILED_IMAGES+=("Dockerfile nftables package install detected")
else
  echo "  ✓ Dockerfile does not install the nftables package"
fi

# Pull + inspect the locally-tagged image if it exists. CI builds the
# image just before this script in its workflow; locally the operator
# can prime the image with `docker build images/firewall-reconciler`.
LOCAL_IMG="${PFWR_IMAGE:-pfwr-libnftnl:local}"
if docker image inspect "$LOCAL_IMG" >/dev/null 2>&1; then
  echo "  inspecting image: $LOCAL_IMG"
  # Run an ad-hoc container that scans common bin paths. The image is
  # distroless so we can't `find` from inside; `docker create` +
  # `docker export` gives us the raw filesystem to grep.
  cid=$(docker create "$LOCAL_IMG")
  trap "docker rm -v '$cid' >/dev/null 2>&1 || true" RETURN
  found=$(docker export "$cid" | tar -t 2>/dev/null | grep -E "(usr/sbin|usr/bin|sbin|bin|usr/local/bin)/nft$" || true)
  docker rm -v "$cid" >/dev/null 2>&1 || true
  if [[ -n "$found" ]]; then
    echo "  ✗ nft binary found in image filesystem:"
    echo "$found" | sed 's/^/      /'
    FAIL=$((FAIL + 1))
    FAILED_IMAGES+=("$LOCAL_IMG contains nft binary")
  else
    echo "  ✓ no nft binary in $LOCAL_IMG (libnftnl netlink-only design intact)"
  fi
else
  echo "  ⊘ $LOCAL_IMG not built locally — skipping image FS scan"
  echo "    To enable: docker build -t $LOCAL_IMG images/firewall-reconciler/"
fi

echo
echo "════════════════════════════════════════════════"
echo "  RESULT: PASS=$PASS  FAIL=$FAIL"
if (( FAIL > 0 )); then
  echo "  Failed: ${FAILED_IMAGES[*]}"
  if [ "${KEEP_LOGS:-0}" = 1 ]; then echo "  Logs in $LOG_DIR"; else echo "  Full logs: rerun with KEEP_LOGS=1"; fi
fi
echo "════════════════════════════════════════════════"
exit $FAIL
