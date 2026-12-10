#!/usr/bin/env bash
# CI guard for Stalwart deployment hygiene.
#
# Fails if:
#   1. A cert-reload CronJob still exists in any overlay's rendered output.
#      (Regression guard: the old CronJob was replaced by Stakater Reloader.)
#   2. The stalwart-mail Deployment is missing the
#      `secret.reloader.stakater.com/reload` annotation in any overlay
#      that includes the stalwart-mail base.
#      (Ensures Reloader is wired to trigger cert + DB-credential restarts.)
#
# Cut 3: updated from the v015 StatefulSet to the v016
# Deployment. Also fixed SC2259 — the previous version piped `$built`
# into `python3 - <<HEREDOC`, but the heredoc redirection won over the
# pipe and python read an empty stdin, so the check silently always
# passed. Now we write to a tempfile and pass the path explicitly.
#
# Exit 0 — all overlays clean.
# Exit 1 — at least one violation found; details printed to stderr.

set -euo pipefail

# `dev` → `dind` (the local-dev overlay was renamed; the guard
# silently skipped it via its missing-path skip, so it was only ever checking
# development+production). Matches the kustomize-build CI job.
OVERLAYS=(dind development production)
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)

failures=0
tmpdir=$(mktemp -d -t ci-stalwart-check.XXXXXX)
trap 'rm -rf "$tmpdir"' EXIT

for overlay in "${OVERLAYS[@]}"; do
  overlay_dir="$REPO_ROOT/k8s/overlays/$overlay"
  if [[ ! -d "$overlay_dir" ]]; then
    echo "skip: $overlay_dir not found"
    continue
  fi

  built_file="$tmpdir/$overlay.yaml"
  if command -v kustomize >/dev/null 2>&1; then
    kustomize build "$overlay_dir" > "$built_file" 2>/dev/null
  else
    kubectl kustomize "$overlay_dir" > "$built_file" 2>/dev/null
  fi

  # ── Check 1: no cert-reload CronJob ──────────────────────────────────────
  if grep -q 'stalwart-cert-reload' "$built_file"; then
    echo "ERROR [$overlay]: stalwart-cert-reload CronJob (or reference) still present." >&2
    echo "       Remove cert-reload-cronjob.yaml and its kustomization entry." >&2
    failures=$((failures + 1))
  fi

  # ── Check 2: v016 Deployment carries the Reloader annotation ────────────
  # Pass the rendered YAML to python3 as an argv-1 file path so heredoc
  # stdin and pipe input don't collide (SC2259).
  if ! python3 - "$built_file" <<'PYEOF'
import sys, yaml
with open(sys.argv[1]) as f:
    docs = list(yaml.safe_load_all(f))
for doc in docs:
    if doc and doc.get('kind') == 'Deployment':
        name = (doc.get('metadata') or {}).get('name', '')
        if name == 'stalwart-mail':
            ann = (doc.get('metadata') or {}).get('annotations') or {}
            if 'secret.reloader.stakater.com/reload' in ann:
                sys.exit(0)
            print('stalwart-mail Deployment missing secret.reloader.stakater.com/reload annotation', file=sys.stderr)
            sys.exit(1)
# Deployment not found — skip (overlay may not include stalwart-mail)
sys.exit(0)
PYEOF
  then
    echo "ERROR [$overlay]: stalwart-mail Deployment is missing the Reloader annotation." >&2
    echo "       Add to metadata.annotations:" >&2
    echo "         secret.reloader.stakater.com/reload: \"stalwart-admin-creds,stalwart-snapshot-restic-repo\"" >&2
    failures=$((failures + 1))
  fi

  # ── Check 3: the PROXY-protocol ports stay off public Services ──────────
  # Stalwart's -proxy listeners (12025…14190) trust their peer to state the
  # client address. On a LoadBalancer/NodePort Service, or one carrying
  # externalIPs (port-exposure sets them on stalwart-mail), they would be
  # published on node addresses, and kube-proxy's masquerade would make that
  # traffic arrive from a pod-CIDR address the listeners trust: anyone could
  # claim any client IP. They belong on the ClusterIP Service
  # stalwart-mail-proxy alone, which the haproxy config targets.
  if ! python3 - "$built_file" "$REPO_ROOT/k8s/base/stalwart-mail/haproxy/configmap.yaml" <<'PYEOF'
import sys, yaml
PROXY_PORTS = {12025, 12465, 12587, 12143, 12993, 12995, 14190}
with open(sys.argv[1]) as f:
    docs = [d for d in yaml.safe_load_all(f) if d]
bad = []
found = False
for d in docs:
    if d.get('kind') != 'Service' or (d.get('metadata') or {}).get('namespace') != 'mail':
        continue
    name = d['metadata']['name']
    spec = d.get('spec') or {}
    ports = {p.get('port') for p in spec.get('ports') or []}
    on = ports & PROXY_PORTS
    if not on:
        continue
    found = True
    if name != 'stalwart-mail-proxy':
        bad.append(f'{name} carries PROXY ports {sorted(on)} — they belong on stalwart-mail-proxy only')
    if spec.get('type', 'ClusterIP') != 'ClusterIP':
        bad.append(f'{name} is type {spec.get("type")} — PROXY ports need ClusterIP (no NodePorts)')
    if spec.get('externalIPs'):
        bad.append(f'{name} has externalIPs — PROXY ports must never be published')
if found:
    cfg = open(sys.argv[2]).read()
    if 'stalwart-mail-proxy.mail.svc.cluster.local:' not in cfg or 'server stalwart stalwart-mail.mail.svc' in cfg:
        bad.append('haproxy config must forward to stalwart-mail-proxy.mail.svc, not stalwart-mail')
for b in bad:
    print(b, file=sys.stderr)
sys.exit(1 if bad else 0)
PYEOF
  then
    echo "ERROR [$overlay]: Stalwart's PROXY-protocol ports are on a Service that publishes them." >&2
    failures=$((failures + 1))
  fi

  echo "ok: $overlay"
done

if (( failures > 0 )); then
  echo "ci-stalwart-check: $failures violation(s) found" >&2
  exit 1
fi

echo "ci-stalwart-check: all overlays clean"
