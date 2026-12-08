#!/usr/bin/env bash
# Tests bootstrap.sh's --release-source (R49): set_release_source and
# seed_release_source_configmap, extracted from the real script.
#
# Asserts: a GitHub owner/repo and an https:// mirror root are accepted (with
# IPv6 and private hosts), and set the right download seam for this node's
# binary (PLATFORM_OPS_REPO / PLATFORM_OPS_RELEASE_TREE); http://, credentials,
# a query, loopback and link-local hosts and garbage are refused with a
# message; the ConfigMap handed to the platform carries the source and the
# origin=bootstrap marker platform-api adopts; no flag, or a ConfigMap that
# already exists, writes nothing; the
# flag is refused on a join (it configures the cluster).
set -uo pipefail
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
BOOTSTRAP="$REPO_ROOT/scripts/bootstrap.sh"
pass=0; fail=0
ok()  { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
check(){ if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1 — expected [$2], got [$3]"; fi; }

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
for fn in set_release_source seed_release_source_configmap; do
  sed -n "/^${fn}() {/,/^}/p" "$BOOTSTRAP" >> "$WORK/f.sh"
  grep -q "^${fn}() {" "$WORK/f.sh" || { echo "FAIL: could not extract ${fn}() from $BOOTSTRAP" >&2; exit 1; }
done

# Prints "src|repo|tree" or "ERROR:<msg>". set_release_source exits through error().
parse() {
  ( RELEASE_SOURCE=""; unset PLATFORM_OPS_REPO PLATFORM_OPS_RELEASE_TREE
    error() { echo "ERROR:$*"; exit 1; }
    # shellcheck source=/dev/null
    source "$WORK/f.sh"
    set_release_source "$1"
    echo "${RELEASE_SOURCE}|${PLATFORM_OPS_REPO:-}|${PLATFORM_OPS_RELEASE_TREE:-}" )
}

echo "── accepted"
check "GitHub repo → binary from that repo"       "insulahq/insula|insulahq/insula|" "$(parse insulahq/insula)"
check "mirror root → binary from <root>/v<ver>"    "https://releases.example.test/insula||https://releases.example.test/insula" "$(parse https://releases.example.test/insula/)"
check "IPv6 host"                                  "https://[2001:db8::1]/x||https://[2001:db8::1]/x" "$(parse 'https://[2001:db8::1]/x')"
check "private host + port (mirror on the mesh)"   "https://10.0.0.5:8443/a||https://10.0.0.5:8443/a" "$(parse https://10.0.0.5:8443/a)"

echo "── refused"
for v in http://releases.example.test https://u:p@example.test 'https://example.test/?x=1' 'https://example.test/#f' \
         a/b/c '' 'https://example.test/a b'; do
  out="$(parse "$v")"
  [[ "$out" == ERROR:*"GitHub owner/repo or an https:// URL"* ]] && ok "refuses '$v'" || bad "refuses '$v' — got [$out]"
done
for v in https://localhost/x https://localhost./x https://LOCALHOST/x https://mirror.localhost/x https://127.0.0.1/x \
         https://127.0.0.1.:8443/x https://169.254.169.254/latest https://0.0.0.0/x 'https://[::1]/x' 'https://[::]/x' \
         'https://[fe80::1]/x' 'https://[::ffff:127.0.0.1]/x'; do
  out="$(parse "$v")"
  [[ "$out" == ERROR:*"link-local"* ]] && ok "refuses '$v' (this machine / link-local)" || bad "refuses '$v' — got [$out]"
done

for v in https://2130706433/x https://0x7f.1/x https://0177.0.0.1/x https://127.1/x; do
  out="$(parse "$v")"
  [[ "$out" == ERROR:*"four plain decimal numbers"* ]] && ok "refuses '$v' (numeric form of an address)" || bad "refuses '$v' — got [$out]"
done
for v in ../.. owner/.. ./repo; do
  out="$(parse "$v")"
  [[ "$out" == ERROR:*"GitHub owner/repo or an https:// URL"* ]] && ok "refuses repo '$v'" || bad "refuses repo '$v' — got [$out]"
done

echo "── handed to the platform"
# kctl stand-in: `get` finds the ConfigMap only when told to, `create … --dry-run
# -o yaml` prints its args, `annotate --local` appends its own, `apply -f -`
# records what it was given.
seed() {
  ( RELEASE_SOURCE="$1"; CM_EXISTS="${2:-no}"
    log() { :; }; warn() { echo "WARN:$*"; }
    kctl() {
      case "$1" in
        get)      [[ "$CM_EXISTS" == yes ]] ;;
        create)   echo "create $*" ;;
        annotate) cat; echo "annotate $*" ;;
        apply)    cat > "$WORK/applied" ;;
      esac
    }
    # shellcheck source=/dev/null
    source "$WORK/f.sh"
    rm -f "$WORK/applied"
    seed_release_source_configmap
    cat "$WORK/applied" 2>/dev/null || echo NOTHING )
}
out="$(seed https://releases.example.test/insula)"
[[ "$out" == *"create configmap platform-release-source --namespace=platform --from-literal=driver=http --from-literal=base=https://releases.example.test/insula"* ]] \
  && ok "mirror → driver=http, base=<root>" || bad "mirror ConfigMap — got [$out]"
[[ "$out" == *"insula.host/release-source-origin=bootstrap"* ]] && ok "marked origin=bootstrap (platform-api adopts it once)" || bad "origin marker — got [$out]"
out="$(seed insulahq/insula)"
[[ "$out" == *"--from-literal=driver=github --from-literal=repo=insulahq/insula"* ]] && ok "repo → driver=github, repo=<owner/repo>" || bad "repo ConfigMap — got [$out]"
check "no --release-source → nothing written" "NOTHING" "$(seed '')"
check "an existing ConfigMap (a re-run) is left alone" "NOTHING" "$(seed https://releases.example.test/insula yes)"

echo "── join"
grep -A3 '^JOIN_REJECTED_FLAGS=(' "$BOOTSTRAP" | grep -q -- '--release-source' \
  && ok "--release-source is refused on a join (it configures the cluster)" || bad "--release-source missing from JOIN_REJECTED_FLAGS"
grep -q -- '--release-source)  set_release_source' "$BOOTSTRAP" && ok "parser wires the flag" || bad "parser does not call set_release_source"
grep -q -- '^  --release-source <owner/repo|https://url>' "$BOOTSTRAP" && ok "--help documents the flag" || bad "--help does not document --release-source"

echo
echo "bootstrap --release-source tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
