#!/usr/bin/env bash
# The panels' script policy (frontend/spa-csp.conf) holds only while the SPA
# has no inline script and no eval, and while every panel's SPA document is
# served with it. A new inline <script> in index.html, a dropped include or a
# relaxed directive would silently reopen the door the policy closes: a script
# injected into the panel can read the tokens in localStorage.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail() { echo "[ci-panel-csp-check] FAIL: $*" >&2; exit 1; }

CSP="$ROOT/frontend/spa-csp.conf"
SHARED="$ROOT/frontend/security-headers.conf"
# One header, sent by the shared file; spa-csp.conf sets the value it sends
# on the SPA document. A second add_header would be enforced alongside.
POLICY=$(grep -E '^set \$insula_csp "' "$CSP") || fail "spa-csp.conf does not set \$insula_csp"
grep -q '^add_header' "$CSP" && fail "spa-csp.conf must set \$insula_csp, not add a header of its own"
[ "$(grep -c '^add_header Content-Security-Policy' "$SHARED")" = 1 ] \
  && grep -qx 'add_header Content-Security-Policy $insula_csp always;' "$SHARED" \
  || fail "security-headers.conf must send exactly one Content-Security-Policy: \$insula_csp"
grep -qx "set \$insula_csp \"frame-ancestors 'self'\";" "$SHARED" || fail "security-headers.conf must default \$insula_csp to frame-ancestors 'self'"
SCRIPT_SRC=$(echo "$POLICY" | grep -oE "script-src [^;\"]*") || fail "the policy has no script-src"
[ "$SCRIPT_SRC" = "script-src 'self'" ] || fail "script-src must be exactly 'self' (got: $SCRIPT_SRC)"
for d in "object-src 'none'" "base-uri 'self'" "frame-ancestors 'self'"; do
  echo "$POLICY" | grep -qF "$d" || fail "the policy must keep $d"
done
echo "$POLICY" | grep -qE "unsafe-eval|wasm-unsafe-eval" && fail "the policy must not allow eval"

for panel in admin-panel tenant-panel; do
  dir="$ROOT/frontend/$panel"
  # No inline script: every <script> in index.html has a src.
  if grep -oE '<script[^>]*>' "$dir/index.html" | grep -vq 'src='; then
    fail "$panel/index.html has an inline <script> — script-src 'self' blocks it; load it from a file"
  fi
  grep -qE '[[:space:]]on[a-z]+=' "$dir/index.html" && fail "$panel/index.html has an inline event handler"
  # The SPA location serves the policy, and re-includes the shared headers.
  spa=$(awk '/^    location \/ \{/,/^    \}/' "$dir/nginx.conf.template")
  echo "$spa" | grep -q 'include /etc/nginx/spa-csp.conf;' || fail "$panel: location / must include spa-csp.conf"
  echo "$spa" | grep -q 'include /etc/nginx/security-headers.conf;' || fail "$panel: location / must re-include security-headers.conf"
  # spa-csp.conf's value must be the last one set, or the default wins.
  order=$(echo "$spa" | grep -oE 'include /etc/nginx/(security-headers|spa-csp)\.conf;' | tr '\n' ' ')
  [ "$order" = "include /etc/nginx/security-headers.conf; include /etc/nginx/spa-csp.conf; " ] \
    || fail "$panel: location / must include spa-csp.conf AFTER security-headers.conf"
  grep -q 'map $insula_request_proto $insula_csp_plain_http' "$dir/nginx.conf.template" \
    || fail "$panel: nginx.conf.template must define \$insula_csp_plain_http (spa-csp.conf uses it)"
  grep -q 'add_header Content-Security-Policy' "$dir/nginx.conf.template" \
    && fail "$panel: nginx.conf.template adds its own Content-Security-Policy; set \$insula_csp instead"
  grep -q 'COPY frontend/spa-csp.conf /etc/nginx/spa-csp.conf' "$dir/Dockerfile" || fail "$panel: Dockerfile must copy spa-csp.conf"
  # Zod would otherwise probe eval on every page load (packages/ui-shared/src/zod-jitless.ts).
  head -5 "$dir/src/main.tsx" | grep -q "^import '@insula/ui-shared/zod-jitless';" \
    || fail "$panel: main.tsx must import '@insula/ui-shared/zod-jitless' first"
done
grep -qx 'config({ jitless: true });' "$ROOT/packages/ui-shared/src/zod-jitless.ts" \
  || fail "packages/ui-shared/src/zod-jitless.ts must set Zod jitless"
echo "[ci-panel-csp-check] OK — the panels serve a script policy their code can live with."
