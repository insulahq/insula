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
POLICY=$(grep -E '^add_header Content-Security-Policy' "$CSP") || fail "spa-csp.conf sets no Content-Security-Policy"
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
  grep -q 'COPY frontend/spa-csp.conf /etc/nginx/spa-csp.conf' "$dir/Dockerfile" || fail "$panel: Dockerfile must copy spa-csp.conf"
  # Zod would otherwise probe eval on every page load (zod-jitless.ts).
  head -5 "$dir/src/main.tsx" | grep -q "^import './zod-jitless';" || fail "$panel: main.tsx must import './zod-jitless' first"
done
echo "[ci-panel-csp-check] OK — the panels serve a script policy their code can live with."
