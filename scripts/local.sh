#!/usr/bin/env bash
set -euo pipefail

# local.sh — Manage the local development stack.
#
# All services run inside k3s using the same Kustomize manifests as production.
#
# Integration mode (everything in k3s):
#   ./scripts/local.sh up          Build images, deploy all pods to k3s
#   ./scripts/local.sh rebuild     Rebuild app images + rollout restart (content-hash skip)
#   ./scripts/local.sh down        Stop everything
#   ./scripts/local.sh reset       Wipe volumes, restart fresh
#
# `rebuild` is the iteration loop — 0s if nothing changed, ~20s per changed
# service. For the topology where the browser is on a different machine than
# the source tree, this is the only mode that works without port-forwarding.
#
# (A `dev` subcommand — apps on the workspace host, infra in k3s — exists in
# the source but is unwired from dispatch because its printed URLs point at
# localhost:3000/5173/5174 which aren't reachable from a remote browser. See
# cmd_dev() if you want to revisit — needs ingress-routing to host ports, or
# in-cluster HMR via hostPath + tsx/vite watch.)
#
# Shared commands:
#   ./scripts/local.sh logs [pod]  Tail logs (all pods or specific one)
#   ./scripts/local.sh status      Show status and endpoints
#   ./scripts/local.sh k3s-shell   Open kubectl shell in k3s
#   ./scripts/local.sh mail-up     Deploy Stalwart mail server (opt-in)
#   ./scripts/local.sh mail-down   Remove Stalwart
#   ./scripts/local.sh mail-status Show mail server state
#   ./scripts/local.sh mail-logs   Tail Stalwart logs
#   ./scripts/local.sh mail-test   Send + receive test mail
#   ./scripts/local.sh webmail-up     Deploy Roundcube (opt-in)
#   ./scripts/local.sh webmail-down   Remove Roundcube
#   ./scripts/local.sh webmail-status Show Roundcube state
#   ./scripts/local.sh webmail-logs   Tail Roundcube logs
#   ./scripts/local.sh bulwark-up     Deploy Bulwark webmail (opt-in, ADR-039)
#   ./scripts/local.sh bulwark-down   Remove Bulwark
#   ./scripts/local.sh bulwark-status Show Bulwark state
#   ./scripts/local.sh bulwark-logs   Tail Bulwark logs
#   ./scripts/local.sh sftp-up     Deploy SFTP gateway (opt-in)
#   ./scripts/local.sh sftp-down   Remove SFTP gateway
#   ./scripts/local.sh sftp-status Show SFTP gateway state
#   ./scripts/local.sh s3-up       Deploy a dev S3 endpoint, versitygw (opt-in)
#   ./scripts/local.sh s3-down     Remove the dev S3 endpoint
#   ./scripts/local.sh s3-status   Show the dev S3 endpoint and its buckets
#   ./scripts/local.sh help        Show this help
#
# Environment: override via .env.local (see .env.local.example)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
readonly PROJECT_DIR

# Fail-fast dependency preflight (docker/helm etc.) — see lib/require-tools.sh.
# shellcheck source=lib/require-tools.sh
source "${SCRIPT_DIR}/lib/require-tools.sh"

COMPOSE_FILE="${PROJECT_DIR}/docker-compose.local.yml"
ENV_FILE="${PROJECT_DIR}/.env.local"
ENV_LOCAL="${PROJECT_DIR}/.env.local.local"

# Load env files. shellcheck can't follow the paths statically since
# they're composed from $PROJECT_DIR — tell it not to try.
# shellcheck disable=SC1090
if [[ -f "$ENV_FILE" ]]; then
  set -a; source "$ENV_FILE"; set +a
fi
# shellcheck disable=SC1090
if [[ -f "$ENV_LOCAL" ]]; then
  set -a; source "$ENV_LOCAL"; set +a
fi

# Defaults — all host ports in 2010-2030 range
#
# PLATFORM_BASE_DOMAIN is the apex for all user-facing URLs (admin, tenant,
# dex, webmail, mail, stalwart subdomains derive from it). The operator's
# internal DNS must resolve *.<base> to the cluster LB — no /etc/hosts
# entries required. Dev default: insula.host.
PLATFORM_BASE_DOMAIN="${PLATFORM_BASE_DOMAIN:-insula.host}"
#
# DIND_INTERNAL_HOST is the hostname this workspace container uses to reach
# the DinD daemon / k3s API (e.g., for `docker exec` into the DinD
# container and for the k3s TLS SAN). It is NEVER part of a user-facing
# URL — all services use subdomains of PLATFORM_BASE_DOMAIN. The legacy
# name DOCKER_HOST_NAME is still honored for backwards compat but renamed
# for clarity.
DIND_INTERNAL_HOST="${DIND_INTERNAL_HOST:-${DOCKER_HOST_NAME:-dind.local}}"
# Keep DOCKER_HOST_NAME as an alias so any sub-scripts / helpers that still
# read it continue to work.
DOCKER_HOST_NAME="${DIND_INTERNAL_HOST}"
PORT_INGRESS_HTTP="${PORT_INGRESS_HTTP:-2010}"
PORT_INGRESS_HTTPS="${PORT_INGRESS_HTTPS:-2011}"
# Backend API is not published — reach it via /api/* through the admin or
# tenant panel ingress (http://admin.insula.host:${PORT_INGRESS_HTTP}).
PORT_DB="${PORT_DB:-2013}"
PORT_REDIS="${PORT_REDIS:-2014}"
PORT_DEX="${PORT_DEX:-2015}"
PORT_K3S_API="${PORT_K3S_API:-2016}"
PORT_WEBMAIL="${PORT_WEBMAIL:-2017}"
PORT_OAUTH2_PROXY="${PORT_OAUTH2_PROXY:-2018}"
PORT_SFTP="${PORT_SFTP:-2019}"
PORT_MAIL_SMTP="${PORT_MAIL_SMTP:-2020}"
PORT_MAIL_SUBMISSION="${PORT_MAIL_SUBMISSION:-2021}"
PORT_MAIL_IMAP="${PORT_MAIL_IMAP:-2022}"
PORT_MAIL_IMAPS="${PORT_MAIL_IMAPS:-2023}"
PORT_MAIL_SMTPS="${PORT_MAIL_SMTPS:-2024}"
PORT_MAIL_POP3="${PORT_MAIL_POP3:-2025}"
PORT_MAIL_POP3S="${PORT_MAIL_POP3S:-2026}"

K3S_CONTAINER="${K3S_CONTAINER:-hosting-platform-k3s-server-1}"

# ─── Phase timing helpers ───────────────────────────────────────────────────
_PHASE_TIMINGS=()
_PHASE_START_EPOCH=""
_DEPLOY_START_EPOCH=""

_phase() {
  local label="$1"
  local now
  now=$(date +%s)
  if [[ -n "$_PHASE_START_EPOCH" ]]; then
    local prev_label="$_PHASE_CURRENT"
    local elapsed=$((now - _PHASE_START_EPOCH))
    _PHASE_TIMINGS+=("${elapsed}s  ${prev_label}")
  fi
  _PHASE_START_EPOCH="$now"
  _PHASE_CURRENT="$label"
  if [[ -z "$_DEPLOY_START_EPOCH" ]]; then
    _DEPLOY_START_EPOCH="$now"
  fi
}

_phase_summary() {
  # Close the current phase
  _phase "(end)"
  local total=$(( $(date +%s) - _DEPLOY_START_EPOCH ))
  echo ""
  echo "─── Phase timings ────────────────────────────────"
  for line in "${_PHASE_TIMINGS[@]}"; do
    printf "  %s\n" "$line"
  done
  printf "  ──\n  %ds  TOTAL\n" "$total"
  echo "──────────────────────────────────────────────────"
  # Reset for next invocation
  _PHASE_TIMINGS=()
  _PHASE_START_EPOCH=""
  _DEPLOY_START_EPOCH=""
  _PHASE_CURRENT=""
}

compose() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

k3s_exec() {
  docker exec "$K3S_CONTAINER" "$@"
}

# ─── Image management ───────────────────────────────────────────────────────

# Compute a content hash of inputs relevant to a given image. Used to skip
# docker build + ctr import when nothing the image depends on has changed.
_image_input_hash() {
  local name="$1"
  case "$name" in
    backend)
      # shellcheck disable=SC2038
      find "${PROJECT_DIR}/backend/src" "${PROJECT_DIR}/packages/api-contracts/src" \
           "${PROJECT_DIR}/backend/package.json" "${PROJECT_DIR}/backend/tsconfig.json" \
           "${PROJECT_DIR}/backend/Dockerfile" "${PROJECT_DIR}/backend/docker-entrypoint.sh" \
           "${PROJECT_DIR}/packages/api-contracts/package.json" \
           "${PROJECT_DIR}/packages/api-contracts/tsconfig.json" \
           "${PROJECT_DIR}/.dockerignore" \
           -type f 2>/dev/null | LC_ALL=C sort | xargs sha256sum 2>/dev/null | sha256sum | awk '{print $1}'
      ;;
    admin-panel|tenant-panel)
      local panel="$name"
      find "${PROJECT_DIR}/frontend/${panel}" "${PROJECT_DIR}/packages/api-contracts/src" \
           "${PROJECT_DIR}/packages/ui-shared" "${PROJECT_DIR}/packages/ui-restore-cart/src" \
           "${PROJECT_DIR}/packages/api-contracts/package.json" \
           "${PROJECT_DIR}/packages/api-contracts/tsconfig.json" \
           "${PROJECT_DIR}/frontend/docker-entrypoint.sh" \
           "${PROJECT_DIR}/.dockerignore" \
           -type f 2>/dev/null | LC_ALL=C sort | xargs sha256sum 2>/dev/null | sha256sum | awk '{print $1}'
      ;;
    file-manager)
      find "${PROJECT_DIR}/images/file-manager" \
           "${PROJECT_DIR}/.dockerignore" \
           -type f 2>/dev/null | LC_ALL=C sort | xargs sha256sum 2>/dev/null | sha256sum | awk '{print $1}'
      ;;
  esac
}

_image_label_hash() {
  local tag="$1"
  docker image inspect "$tag" --format '{{ index .Config.Labels "hp.input-hash" }}' 2>/dev/null || true
}

_image_in_k3s() {
  local tag="$1"
  docker exec "$K3S_CONTAINER" ctr images ls -q 2>/dev/null \
    | grep -qx "docker.io/${tag}"
}

# Import a docker image into k3s containerd with stderr surfaced and one
# retry. containerd can transiently refuse imports during warmup (seen
# repeatedly after `reset` when the k3s node restarts), so a blind silent
# pipeline loses visibility when the race bites.
_import_into_k3s() {
  local tag="$1"
  local attempt
  for attempt in 1 2; do
    if docker save "$tag" | docker exec -i "$K3S_CONTAINER" ctr images import - 2>&1 | sed 's/^/    /'; then
      return 0
    fi
    if (( attempt < 2 )); then
      echo "    (import failed, retrying in 2s...)"
      sleep 2
    fi
  done
  echo "    ERROR: import of $tag into k3s failed after 2 attempts" >&2
  return 1
}

_build_and_import() {
  local name="$1" context="$2" dockerfile="$3"
  local tag="hosting-platform/${name}:local"

  # Content-hash skip: compare desired input hash against the image's label.
  local want got
  want=$(_image_input_hash "$name")
  got=$(_image_label_hash "$tag")

  if [[ -n "$want" && "$want" == "$got" ]]; then
    # Build is unnecessary. But check k3s containerd actually still has the
    # image — after `down -v` or `dev` mode wiping k3s volumes, the Docker
    # daemon still has the tagged image but containerd does not, which caused
    # ErrImagePull when deployments scaled back up.
    if _image_in_k3s "$tag"; then
      echo "  ✓ ${name}: unchanged (hash ${want:0:12}), skipping build + import"
      echo "HP_IMAGE_UNCHANGED_${name}=1" >> "${PROJECT_DIR}/.local.build-state"
      return 0
    fi
    echo "  ↻ ${name}: unchanged but missing from k3s — re-importing"
    if ! _import_into_k3s "$tag"; then
      return 1
    fi
    # Treat as changed so cmd_rebuild rolls out pods that may be stuck in ErrImagePull
    echo "HP_IMAGE_CHANGED_${name}=1" >> "${PROJECT_DIR}/.local.build-state"
    return 0
  fi

  echo "  Building ${name}..."
  DOCKER_BUILDKIT=1 docker build \
    --label "hp.input-hash=${want}" \
    -t "$tag" -f "${PROJECT_DIR}/${dockerfile}" "${PROJECT_DIR}/${context}" -q >/dev/null
  echo "  Importing ${name} into k3s..."
  if ! _import_into_k3s "$tag"; then
    return 1
  fi
  echo "HP_IMAGE_CHANGED_${name}=1" >> "${PROJECT_DIR}/.local.build-state"
}

_build_all_images() {
  echo "Building and importing images into k3s (content-hash skip)..."
  # Reset build-state file so cmd_rebuild knows exactly which images changed.
  : > "${PROJECT_DIR}/.local.build-state"
  # Serial, not parallel. Concurrent `ctr images import` calls into the
  # same containerd socket race during k3s warmup — we lost three consecutive
  # `./scripts/local.sh reset` + `up` runs to transient import errors. A
  # ~3s speedup on cold start isn't worth the flakiness.
  local names=("backend" "admin-panel" "tenant-panel")
  local dockerfiles=("backend/Dockerfile" "frontend/admin-panel/Dockerfile" "frontend/tenant-panel/Dockerfile")
  local i
  for i in "${!names[@]}"; do
    if ! _build_and_import "${names[$i]}" "." "${dockerfiles[$i]}"; then
      echo "ERROR: ${names[$i]} build or import failed — see output above"
      return 1
    fi
  done

  # Node-terminal image — the privileged-Pod harness for the admin
  # terminal feature. Pod-spec defaults to the GHCR tag; we tag the
  # local build with the same name so kubelet's IfNotPresent policy
  # uses the in-cluster copy.
  if [[ -d "${PROJECT_DIR}/images/node-terminal" ]]; then
    _build_and_import "node-terminal" "images/node-terminal" "images/node-terminal/Dockerfile"
    local node_terminal_changed=false
    if grep -q '^HP_IMAGE_CHANGED_node-terminal=' "${PROJECT_DIR}/.local.build-state" 2>/dev/null; then
      node_terminal_changed=true
    fi
    if [[ "$node_terminal_changed" == true ]] || ! _image_in_k3s "ghcr.io/insulahq/insula/node-terminal:latest"; then
      docker tag "hosting-platform/node-terminal:local" \
        "ghcr.io/insulahq/insula/node-terminal:latest"
      docker save "ghcr.io/insulahq/insula/node-terminal:latest" \
        | docker exec -i "$K3S_CONTAINER" ctr images import - >/dev/null 2>&1
    fi
  fi

  # Sidecar image — content-hashed like the others. Base manifests reference
  # it by GHCR name, so on a real rebuild we also re-tag + re-import under
  # that name. The tag itself is idempotent and free; we only re-save+import
  # when the local image was actually rebuilt.
  if [[ -d "${PROJECT_DIR}/images/file-manager" ]]; then
    _build_and_import "file-manager" "images/file-manager" "images/file-manager/Dockerfile"
    # Backend references this image as the bare `file-manager:latest`
    # (see getFileManagerImage() helper at backend/src/modules/file-manager/image.ts).
    # Also keep the GHCR-prefixed tag for production parity — both point at
    # the same image. Re-import when the build changed OR when the target
    # tag is missing from k3s containerd (e.g. after `down -v` wiped it).
    local sidecar_changed=false
    if grep -q '^HP_IMAGE_CHANGED_file-manager=' "${PROJECT_DIR}/.local.build-state" 2>/dev/null; then
      sidecar_changed=true
    fi
    if [[ "$sidecar_changed" == true ]] || ! _image_in_k3s "file-manager:latest"; then
      docker tag "hosting-platform/file-manager:local" "file-manager:latest"
      docker save "file-manager:latest" \
        | docker exec -i "$K3S_CONTAINER" ctr images import - >/dev/null 2>&1
    fi
    if [[ "$sidecar_changed" == true ]] || ! _image_in_k3s "ghcr.io/insulahq/insula/file-manager:latest"; then
      docker tag "hosting-platform/file-manager:local" \
        "ghcr.io/insulahq/insula/file-manager:latest"
      docker save "ghcr.io/insulahq/insula/file-manager:latest" \
        | docker exec -i "$K3S_CONTAINER" ctr images import - >/dev/null 2>&1
    fi
  fi
  echo "  All images imported"
}

# ─── k3s infrastructure ─────────────────────────────────────────────────────

_ensure_k3s_running() {
  if ! docker ps --format '{{.Names}}' 2>/dev/null | grep -q "k3s-server"; then
    echo "Starting k3s cluster..."
    compose up -d k3s-server
    # Wait for k3s API before running init (avoids retry loop inside init container)
    echo "Waiting for k3s API..."
    local retries=0
    while ! docker exec "$K3S_CONTAINER" kubectl get nodes --no-headers &>/dev/null; do
      retries=$((retries + 1))
      if (( retries > 30 )); then
        echo "ERROR: k3s API not available after 60s"
        return 1
      fi
      sleep 2
    done
    # Skip init if cert-manager + cnpg already installed (volumes
    # preserved). Otherwise run the heavyweight init Job. Note the
    # check no longer includes ingress-nginx (Traefik replaced it) —
    # the Traefik install is a separate phase below.
    if k3s_exec kubectl get deploy cert-manager -n cert-manager >/dev/null 2>&1 \
       && k3s_exec kubectl get deploy cnpg-controller-manager -n cnpg-system >/dev/null 2>&1; then
      echo "k3s infra already installed — skipping init"
    else
      echo "Running k3s init (cert-manager, cnpg, namespaces)..."
      compose up k3s-init
    fi
  else
    echo "k3s already running"
  fi
  # Label the single DinD node with the production "system" role label
  # so manifests that pin via nodeSelector
  # `insula.host/node-role=server` (CNPG cluster, system
  # Deployments) actually schedule. Without this, postgres-1 stays Pending
  # forever and nothing comes up. Idempotent — kubectl label --overwrite.
  k3s_exec kubectl label node --all \
    insula.host/node-role=server --overwrite >/dev/null 2>&1 || true

  # Traefik v3 + CrowdSec bouncer + ModSec plugin — same helm install
  # as scripts/bootstrap.sh's install_traefik so the local DinD stack
  # mirrors production. Skip if Traefik DaemonSet already exists.
  _install_traefik_local
}

# ─── Traefik install (mirrors scripts/bootstrap.sh install_traefik) ────────

# Constants must match scripts/bootstrap.sh — bump in lockstep.
TRAEFIK_CHART_VERSION_LOCAL="40.2.0"
CROWDSEC_PLUGIN_MODULE_LOCAL="github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin"
CROWDSEC_PLUGIN_VERSION_LOCAL="v1.4.4"
# Insula's own ModSecurity plugin, loaded locally from a ConfigMap (see
# MODSECURITY_PLUGIN_MODULE in scripts/bootstrap.sh).
MODSECURITY_PLUGIN_MODULE_LOCAL="github.com/insulahq/insula/traefik-plugins/modsecurity"

# Generate / load the per-cluster CrowdSec bouncer key and ensure it
# exists as a K8s Secret in BOTH `crowdsec` AND `traefik` namespaces.
# Idempotent — reuses an existing key if one is already in either
# namespace. Mirrors scripts/bootstrap.sh's generate_crowdsec_bouncer_key.
_generate_crowdsec_bouncer_key_local() {
  local secret_name="crowdsec-bouncer-key"
  local key_value
  if k3s_exec kubectl get secret -n crowdsec "$secret_name" >/dev/null 2>&1; then
    key_value=$(k3s_exec kubectl get secret -n crowdsec "$secret_name" -o jsonpath='{.data.bouncer-key}' | base64 -d)
  elif k3s_exec kubectl get secret -n traefik "$secret_name" >/dev/null 2>&1; then
    key_value=$(k3s_exec kubectl get secret -n traefik "$secret_name" -o jsonpath='{.data.bouncer-key}' | base64 -d)
  else
    echo "Generating CrowdSec bouncer key..."
    key_value=$(head -c 32 /dev/urandom | base64 | tr -d '/+=' | head -c 40)
  fi
  for ns in crowdsec traefik; do
    k3s_exec kubectl get ns "$ns" >/dev/null 2>&1 \
      || k3s_exec kubectl create namespace "$ns" >/dev/null
    k3s_exec sh -c "kubectl create secret generic '$secret_name' \
      --namespace '$ns' \
      --from-literal=bouncer-key='$key_value' \
      --dry-run=client -o yaml | kubectl apply -f -" >/dev/null
  done
}

# Render the Traefik helm install on the workstation host (where helm
# is available — rancher/k3s container doesn't ship helm) and apply
# the rendered YAML inside the k3s container. Same flag-set as
# scripts/bootstrap.sh install_traefik so the local DinD WAF chain
# matches production.
_install_traefik_local() {
  if k3s_exec kubectl get daemonset -n traefik traefik >/dev/null 2>&1; then
    echo "Traefik already installed — skipping helm install."
    return 0
  fi

  command -v helm >/dev/null 2>&1 \
    || { echo "ERROR: helm not found on PATH — install helm to bring up the local Traefik stack." >&2; return 1; }

  echo "Generating CrowdSec bouncer key Secret (crowdsec + traefik namespaces)..."
  _generate_crowdsec_bouncer_key_local

  # The ModSecurity plugin source, before the DaemonSet that mounts it.
  local modsec_src="${SCRIPT_DIR}/../k8s/base/traefik/plugins/modsecurity" modsec_cm
  k3s_exec kubectl create namespace traefik --dry-run=client -o yaml \
    | docker exec -i "$K3S_CONTAINER" kubectl apply -f - >/dev/null
  modsec_cm="$(jq -n --rawfile go "${modsec_src}/modsecurity.go" --rawfile mod "${modsec_src}/go.mod" \
    --rawfile yml "${modsec_src}/.traefik.yml" '{apiVersion: "v1", kind: "ConfigMap",
      metadata: {name: "traefik-plugin-modsecurity", namespace: "traefik",
                 annotations: {"kustomize.toolkit.fluxcd.io/prune": "disabled"}},
      data: {"modsecurity.go": $go, "go.mod": $mod, ".traefik.yml": $yml}}')"
  echo "$modsec_cm" | docker exec -i "$K3S_CONTAINER" kubectl apply -f - >/dev/null

  echo "Installing Traefik v3 (helm template + kubectl apply)..."
  helm repo add traefik https://traefik.github.io/charts >/dev/null 2>&1 || true
  helm repo update >/dev/null 2>&1

  # Apply Traefik CRDs FIRST. The Helm chart ships them in `crds/`,
  # which `helm template` does NOT render — only `helm install` does.
  # Without this step the subsequent kustomize apply fails with
  # "no matches for kind IngressRoute / Middleware in version
  # traefik.io/v1alpha1". Pull the chart locally, apply its crds/.
  local chart_dir
  chart_dir=$(mktemp -d)
  helm pull traefik/traefik --version "${TRAEFIK_CHART_VERSION_LOCAL}" --untar -d "${chart_dir}" >/dev/null 2>&1
  if [[ -d "${chart_dir}/traefik/crds" ]]; then
    cat "${chart_dir}/traefik/crds"/traefik.io_*.yaml | docker exec -i "$K3S_CONTAINER" kubectl apply --server-side -f - >/dev/null
  fi
  rm -rf "${chart_dir}"

  local rendered
  rendered=$(helm template traefik traefik/traefik \
    --version "${TRAEFIK_CHART_VERSION_LOCAL}" \
    --namespace traefik \
    --set deployment.kind=DaemonSet \
    --set 'ports.web.hostPort=80' \
    --set 'ports.websecure.hostPort=443' \
    --set service.spec.type=ClusterIP \
    --set providers.kubernetesCRD.enabled=true \
    --set providers.kubernetesCRD.allowCrossNamespace=true \
    --set providers.kubernetesCRD.allowExternalNameServices=true \
    --set providers.kubernetesIngress.enabled=false \
    --set "experimental.plugins.crowdsec.moduleName=${CROWDSEC_PLUGIN_MODULE_LOCAL}" \
    --set "experimental.plugins.crowdsec.version=${CROWDSEC_PLUGIN_VERSION_LOCAL}" \
    --set 'experimental.localPlugins.modsecurity.type=localPath' \
    --set "experimental.localPlugins.modsecurity.moduleName=${MODSECURITY_PLUGIN_MODULE_LOCAL}" \
    --set "experimental.localPlugins.modsecurity.mountPath=/plugins-local/src/${MODSECURITY_PLUGIN_MODULE_LOCAL}" \
    --set 'experimental.localPlugins.modsecurity.volumeName=traefik-plugin-modsecurity' \
    --set 'deployment.additionalVolumes[0].name=traefik-plugin-modsecurity' \
    --set 'deployment.additionalVolumes[0].configMap.name=traefik-plugin-modsecurity' \
    --set 'volumes[0].name=crowdsec-bouncer-key' \
    --set 'volumes[0].mountPath=/var/run/secrets/crowdsec' \
    --set 'volumes[0].type=secret' \
    --set 'additionalArguments[0]=--entryPoints.web.forwardedHeaders.trustedIPs=127.0.0.1/32' \
    --set 'additionalArguments[1]=--entryPoints.websecure.forwardedHeaders.trustedIPs=127.0.0.1/32' \
    --set 'additionalArguments[2]=--entryPoints.web.http2.maxConcurrentStreams=100' \
    --set 'additionalArguments[3]=--entryPoints.websecure.http2.maxConcurrentStreams=100' \
    --set resources.requests.cpu=50m \
    --set resources.requests.memory=128Mi \
    --set resources.limits.memory=1Gi)

  # Pipe via stdin so we don't have to copy the file into the container.
  echo "$rendered" | docker exec -i "$K3S_CONTAINER" kubectl apply -f -

  echo "Waiting for Traefik DaemonSet (timeout 120s)..."
  k3s_exec kubectl wait --for=condition=Ready pod \
    -l app.kubernetes.io/name=traefik -n traefik --timeout=120s >/dev/null

  echo "Traefik installed. Plugins:"
  k3s_exec kubectl logs -n traefik daemonset/traefik 2>&1 \
    | grep -E "Loading plugins|Plugins loaded" | head -2 || true
}

_sync_manifests() {
  # Copy k8s manifests into k3s container for kubectl apply
  docker exec "$K3S_CONTAINER" rm -rf /tmp/k8s-sync >/dev/null 2>&1 || true
  docker cp "${PROJECT_DIR}/k8s" "${K3S_CONTAINER}:/tmp/k8s-sync" >/dev/null
}

_apply_dev_overlay() {
  echo "Applying dev overlay..."
  _sync_manifests
  # Production deploys via Flux Kustomization with postBuild.substituteFrom
  # which expands ${DOMAIN} from the cluster-config ConfigMap. Plain
  # `kubectl apply -k` does NOT do that — the literal "${DOMAIN}" survives
  # into the API server which rejects it as an invalid hostname. We render
  # locally with kustomize then envsubst-only-DOMAIN, then apply.
  #
  # We use `envsubst '${DOMAIN}'` (with the explicit allowlist) instead of
  # bare `envsubst` so other dollar-sign sequences in the manifests
  # (Stalwart's ${...} that Flux escapes, shell snippets in CronJobs, etc.)
  # pass through untouched.
  #
  # The `kubectl apply -f -` runs INSIDE the k3s container so the cluster
  # sees the envsubst-expanded YAML; we copy the rendered file in via
  # docker exec stdin.
  #
  # Pre-create namespaces that the base manifest references but only exist
  # in production (calico-system, longhorn-system, tigera-operator). The
  # LimitRange resources targeting those namespaces are no-ops in DinD but
  # we want apply to be clean (no NotFound errors in the log).
  k3s_exec kubectl create namespace calico-system 2>/dev/null || true
  k3s_exec kubectl create namespace longhorn-system 2>/dev/null || true
  k3s_exec kubectl create namespace tigera-operator 2>/dev/null || true

  local rendered
  rendered=$(k3s_exec kubectl kustomize /tmp/k8s-sync/overlays/dind 2>&1) || {
    echo "  kustomize build failed:"
    echo "$rendered" | sed 's/^/    /'
    return 1
  }
  # Substitute only the exact token ${DOMAIN}. Using sed instead of envsubst
  # (which is not always installed) and matching the literal token only
  # avoids accidentally rewriting other shell-style variables (Stalwart
  # bootstrap CronJob escapes, etc.).
  rendered=$(echo "$rendered" | sed "s|\${DOMAIN}|${PLATFORM_BASE_DOMAIN}|g")
  rendered=$(_collapse_flux_escapes "$rendered")
  # Stage the rendered manifest on the workspace side then docker-cp into
  # the k3s container. Piping via `docker exec ... sh -c 'cat > file'`
  # silently fails when -i is missing (no stdin attached) — we hit that
  # exact bug in the broken-DinD recovery.
  local staged="${PROJECT_DIR}/.local.k8s-rendered.yaml"
  echo "$rendered" > "$staged"
  docker cp "$staged" "${K3S_CONTAINER}:/tmp/k8s-rendered.yaml"
  # Cold-start CRD ordering: the rendered manifest contains CRs (e.g. the
  # barman-cloud ObjectStore) whose CRDs are registered by operator pods
  # that are still pulling images during the first apply. One bounded
  # retry after a short wait absorbs that race instead of aborting `up`
  # before migrations + seed ever run.
  #
  # Capture-then-print so the retry decision rides on KUBECTL's exit
  # status alone — a display pipeline (`| grep -v "^$"`) would substitute
  # grep's status under pipefail and could mislabel an all-blank success
  # as a failure.
  local apply_log
  if ! apply_log=$(k3s_exec kubectl apply -f /tmp/k8s-rendered.yaml 2>&1); then
    printf '%s\n' "$apply_log" | grep -v "^$" | sed 's/^/  /' || true
    echo "  apply failed — likely CRD registration still in flight on cold start; retrying once in 15s..."
    sleep 15
    apply_log=$(k3s_exec kubectl apply -f /tmp/k8s-rendered.yaml 2>&1)  # set -e: 2nd failure aborts
  fi
  printf '%s\n' "$apply_log" | grep -v "^$" | sed 's/^/  /' || true
}

_wait_for_cnpg_cluster() {
  # CNPG bootstrap creates a Cluster CR which the operator reconciles into:
  # 1) PVC for instance-1, 2) initdb Job pod, 3) Pod for instance-1.
  # Cold start with image pull (postgresql:17.5 is ~250 MiB) takes 90-180s.
  # We wait on the operator's `Ready` condition rather than pod-Ready because
  # CNPG's bootstrap Pods come and go — a single `kubectl wait pod --all`
  # races those transitions and reports false negatives.
  local ns="${1:-platform}"
  local name="${2:-postgres}"
  if ! k3s_exec kubectl -n "$ns" get cluster.postgresql.cnpg.io "$name" >/dev/null 2>&1; then
    return 0
  fi
  echo "Waiting for CNPG Cluster ${ns}/${name} to be Ready (up to 300s)..."
  if ! k3s_exec kubectl -n "$ns" wait --for=condition=Ready \
       cluster.postgresql.cnpg.io/"$name" --timeout=300s 2>/dev/null; then
    echo "CNPG Cluster ${ns}/${name} not Ready. Status:"
    k3s_exec kubectl -n "$ns" get cluster.postgresql.cnpg.io "$name" -o wide | sed 's/^/  /'
    k3s_exec kubectl -n "$ns" get pvc,pods -l cnpg.io/cluster="$name" | sed 's/^/  /'
    return 1
  fi
}

_wait_for_pods() {
  local ns="${1:-platform}"
  echo "Waiting for pods in ${ns}..."
  k3s_exec kubectl wait --for=condition=Ready pod --all -n "$ns" --timeout=180s 2>/dev/null || {
    echo "Some pods not ready. Status:"
    k3s_exec kubectl get pods -n "$ns" | sed 's/^/  /'
    return 1
  }
}

_run_migrations_and_seed() {
  echo "Running database migrations + seed..."
  if ! k3s_exec kubectl exec -n platform deploy/platform-api -- node dist/db/migrate.js 2>&1 | tail -5 | sed 's/^/  /'; then
    echo "  ERROR: migrations failed"
    return 1
  fi
  # Inject local-dev system_settings defaults so a fresh `reset` + `up`
  # comes up with usable branding already populated. seed.ts respects
  # admin-configured values (uses COALESCE in ON CONFLICT DO UPDATE), so
  # running this repeatedly never clobbers a value the admin has changed.
  # kubectl exec has no --env flag (that's for `kubectl run`), so we wrap
  # in sh -c and export each value inline. All user-facing URLs derive
  # from PLATFORM_BASE_DOMAIN + the ingress port.
  local base="${PLATFORM_BASE_DOMAIN}"
  local http_port="${PORT_INGRESS_HTTP}"
  k3s_exec kubectl exec -n platform deploy/platform-api -- sh -c "
    export PLATFORM_BASE_DOMAIN='${base}'
    export ADMIN_PANEL_URL='http://admin.${base}:${http_port}'
    export TENANT_PANEL_URL='http://tenant.${base}:${http_port}'
    export SUPPORT_EMAIL='admin@${base}'
    export INGRESS_BASE_DOMAIN='${base}'
    export PLATFORM_NAME='Hosting Platform (local dev)'
    node dist/db/seed.js
  " 2>&1 | tail -10 | sed 's/^/  /' || true
}

_bootstrap_stalwart_reader() {
  # The Drizzle migration creates stalwart_reader as NOLOGIN. Set the dev password
  # so Stalwart can authenticate to the platform DB.
  # Resolve current primary. Cluster name was renamed
  # `postgres` → `system-db` in the PG18 migration; try the
  # canonical name first, then legacy CNPG name, then legacy postgres-0.
  local pg_pod
  pg_pod=$(k3s_exec kubectl -n platform get pods \
    -l cnpg.io/cluster=system-db,role=primary \
    -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
  if [[ -z "$pg_pod" ]]; then
    pg_pod=$(k3s_exec kubectl -n platform get pods \
      -l cnpg.io/cluster=postgres,role=primary \
      -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
  fi
  pg_pod="${pg_pod:-postgres-0}"
  k3s_exec kubectl exec -n platform "$pg_pod" -- \
    psql -U platform -d platform \
    -c "ALTER ROLE stalwart_reader WITH LOGIN PASSWORD 'stalwart-dev-reader-pw';" \
    >/dev/null 2>&1 || true
}

_generate_stalwart_secret() {
  # Invoke the shared helper that generates bcrypt-hashed admin + master
  # credentials + the platform-ns mirror Secret. Helper is idempotent:
  # if mail/stalwart-secrets already exists it's a no-op.
  # We run the helper on the host (this machine) but target k3s inside DinD
  # via `docker exec`.
  # Pin the master password to the value the dind mail-secrets manifest
  # asserts, so stalwart-secrets/MASTER_SECRET (the bcrypt hash Stalwart
  # seeds the principal from) and mail-secrets/STALWART_MASTER_PASSWORD (the
  # cleartext every master-proxy login uses) agree from the first boot.
  # Without this the generator invents a random password, the two disagree,
  # and `<mailbox>%<master>` auth fails — breaking webmail impersonation and
  # mailbox migration until the principals-sync reconciler heals it.
  # Read from the manifest so there is ONE literal, not two.
  # Two candidate paths: mail-secrets moved from the roundcube overlay to the
  # stalwart-mail overlay (it is the mail stack's Secret, not webmail's).
  # awk ABORTS on a missing file, so probe them one at a time.
  local dev_master_pw="" _mf
  for _mf in "${PROJECT_DIR}/k8s/overlays/dind/stalwart-mail/mail-secrets.yaml" \
             "${PROJECT_DIR}/k8s/overlays/dind/roundcube/secret.yaml"; do
    [[ -r "$_mf" ]] || continue
    dev_master_pw=$(awk -F'"' '/^  STALWART_MASTER_PASSWORD:/{print $2; exit}' "$_mf")
    [[ -n "$dev_master_pw" ]] && break
  done
  if [[ -z "$dev_master_pw" ]]; then
    echo "  ⊘ could not read STALWART_MASTER_PASSWORD from the dind mail-secrets manifest;" >&2
    echo "    falling back to a random master password (master-proxy auth will need the" >&2
    echo "    principals-sync reconciler to converge it)." >&2
  fi
  STALWART_MASTER_PASSWORD="$dev_master_pw" \
  KUBECTL="docker exec -i ${K3S_CONTAINER} kubectl" \
    "${SCRIPT_DIR}/generate-stalwart-secret.sh" \
      --hostname="mail.${PLATFORM_BASE_DOMAIN}" \
      --db-password='stalwart-dev-reader-pw' \
      --db-host='platform-postgres.mail.svc.cluster.local' \
      --db-name='platform' \
      --db-user='stalwart_reader'
}

_cleanup_stale_namespaces() {
  local orphan_count
  orphan_count=$(k3s_exec kubectl get ns --no-headers 2>/dev/null \
    | awk '/^tenant-smoke-test-/ {n++} END {print n+0}')
  if (( orphan_count > 5 )); then
    echo "  Cleaning up $orphan_count stale smoke-test namespaces..."
    k3s_exec kubectl get ns --no-headers 2>/dev/null \
      | awk '/^tenant-smoke-test-/ {print $1}' \
      | while read -r ns; do
          k3s_exec kubectl delete ns "$ns" --wait=false >/dev/null 2>&1 || true
        done
  fi
}

# ─── Main commands ──────────────────────────────────────────────────────────

cmd_up() {
  echo "═══ Integration Mode: Full k3s ═══"
  echo ""
  # Run k3s infra bringup and image builds in parallel — they are
  # independent on a cold start (k8s API downloads + pod rollouts vs
  # local docker build). Image build typically finishes within the
  # time k3s-init waits for cert-manager + ingress-nginx.
  _phase "k3s infra + image build (overlapped)"
  local build_log
  build_log=$(mktemp)
  (_build_all_images) >"$build_log" 2>&1 &
  local build_pid=$!
  _ensure_k3s_running
  if ! wait "$build_pid"; then
    echo "ERROR: image build failed — log:"
    sed 's/^/  /' "$build_log"
    rm -f "$build_log"
    return 1
  fi
  sed 's/^/  /' "$build_log"
  rm -f "$build_log"

  # The platform-api Deployment mounts `platform-stalwart-creds` as a volume
  # unconditionally (see backend-patch.yaml). Without that Secret the pod
  # sits in ContainerCreating forever. The helper is idempotent — no-op
  # when the Secret already exists — so cheap to call every up.
  _phase "ensure stalwart creds"
  _generate_stalwart_secret

  _phase "kustomize apply"
  _apply_dev_overlay

  # Rollout-restart any deployments whose image actually changed. Without this,
  # a rebuild with the same `:local` tag leaves the old pod running because the
  # Deployment spec didn't change. cmd_rebuild does this too — the warm-path
  # of cmd_up needs the same behaviour.
  local state_file="${PROJECT_DIR}/.local.build-state"
  local changed_deploys=()
  if grep -q '^HP_IMAGE_CHANGED_backend=' "$state_file" 2>/dev/null; then
    changed_deploys+=(deploy/platform-api)
  fi
  if grep -q '^HP_IMAGE_CHANGED_admin-panel=' "$state_file" 2>/dev/null; then
    changed_deploys+=(deploy/admin-panel)
  fi
  if grep -q '^HP_IMAGE_CHANGED_tenant-panel=' "$state_file" 2>/dev/null; then
    changed_deploys+=(deploy/tenant-panel)
  fi
  if (( ${#changed_deploys[@]} > 0 )); then
    _phase "rollout restart (changed images)"
    echo "Rolling out: ${changed_deploys[*]}"
    k3s_exec kubectl rollout restart "${changed_deploys[@]}" -n platform
  fi

  _phase "wait for CNPG cluster"
  _wait_for_cnpg_cluster platform postgres

  _phase "wait for pods"
  _wait_for_pods platform
  if (( ${#changed_deploys[@]} > 0 )); then
    for d in "${changed_deploys[@]}"; do
      k3s_exec kubectl rollout status "$d" -n platform --timeout=120s
    done
  fi
  _phase "migrations + seed"
  _run_migrations_and_seed
  _phase "post-bootstrap"
  _bootstrap_stalwart_reader
  _cleanup_stale_namespaces
  _phase_summary
  echo ""
  cmd_status
}

# cmd_dev — currently unwired from dispatch. Left intact so we can revisit.
#
# The idea: run infrastructure (postgres, redis, dex, oauth2-proxy) in k3s and
# scale the app deployments to 0, then run `npm run dev` on the host for HMR.
# Problem in our topology: the workspace container is not the user's browser
# machine, and the printed URLs (localhost:3000/5173/5174) aren't reachable
# from outside. Revisiting this would mean either (a) publishing host dev
# server ports in the 2010-2030 range with an ingress rewrite in front, or
# (b) in-cluster HMR via hostPath + tsx watch / vite --host.
cmd_dev() {
  echo "═══ Fast-Dev Mode: Infra in k3s, apps on host ═══"
  echo ""
  _phase "k3s infra"
  _ensure_k3s_running
  _phase "kustomize apply"
  _apply_dev_overlay
  _phase "scale down app pods"
  echo "Scaling down app pods (running on host instead)..."
  k3s_exec kubectl scale deploy platform-api admin-panel tenant-panel -n platform --replicas=0 2>/dev/null
  _phase "wait for infra pods"
  echo "Waiting for infrastructure pods..."
  k3s_exec kubectl wait --for=condition=Ready pod -l app=postgres -n platform --timeout=120s 2>/dev/null || true
  k3s_exec kubectl wait --for=condition=Ready pod -l app=redis -n platform --timeout=60s 2>/dev/null || true
  _phase "post-bootstrap"
  _bootstrap_stalwart_reader
  _phase_summary
  echo ""
  echo "════════════════════════════════════════════════"
  echo "  Infrastructure ready!"
  echo ""
  echo "  Services in k3s:"
  echo "    PostgreSQL:   ${DOCKER_HOST_NAME}:${PORT_DB}"
  echo "    Redis:        ${DOCKER_HOST_NAME}:${PORT_REDIS}"
  echo "    Dex OIDC:     ${DOCKER_HOST_NAME}:${PORT_DEX}"
  echo ""
  echo "  Run in separate terminals:"
  echo "    cd backend && DATABASE_URL=postgresql://platform:local-dev-password@${DOCKER_HOST_NAME}:${PORT_DB}/platform \\"
  echo "      REDIS_URL=redis://${DOCKER_HOST_NAME}:${PORT_REDIS} \\"
  echo "      JWT_SECRET=local-dev-jwt-secret-not-for-production-use \\"
  echo "      PLATFORM_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \\"
  echo "      PLATFORM_INTERNAL_SECRET=local-dev-platform-internal-secret-please-rotate \\"
  echo "      DISABLE_RATE_LIMIT=true \\"
  echo "      npm run dev"
  echo ""
  echo "    cd frontend/admin-panel && npm run dev"
  echo "    cd frontend/tenant-panel && npm run dev"
  echo ""
  echo "  Access:"
  echo "    Backend:      http://localhost:3000"
  echo "    Admin Panel:  http://localhost:5173"
  echo "    Client Panel: http://localhost:5174"
  echo "════════════════════════════════════════════════"
}

cmd_down() {
  echo "Stopping local stack..."
  compose down
}

cmd_reset() {
  echo "Resetting local stack (wiping all volumes)..."
  compose down -v
  echo "Starting fresh..."
  cmd_up
}

cmd_rebuild() {
  echo "Rebuilding app images..."
  if ! docker ps --format '{{.Names}}' 2>/dev/null | grep -q "k3s-server"; then
    echo "ERROR: k3s is not running. Use ./scripts/local.sh up first."
    return 1
  fi
  _phase "image build"
  _build_all_images

  # Only restart deployments whose image actually changed (content-hash skip).
  # shellcheck disable=SC1090,SC1091
  local state_file="${PROJECT_DIR}/.local.build-state"
  local changed_deploys=()
  if grep -q '^HP_IMAGE_CHANGED_backend=' "$state_file" 2>/dev/null; then
    changed_deploys+=(deploy/platform-api)
  fi
  if grep -q '^HP_IMAGE_CHANGED_admin-panel=' "$state_file" 2>/dev/null; then
    changed_deploys+=(deploy/admin-panel)
  fi
  if grep -q '^HP_IMAGE_CHANGED_tenant-panel=' "$state_file" 2>/dev/null; then
    changed_deploys+=(deploy/tenant-panel)
  fi

  if (( ${#changed_deploys[@]} == 0 )); then
    echo "  No images changed — skipping rollout."
    _phase_summary
    echo ""
    cmd_status
    return 0
  fi

  _phase "rollout restart"
  echo "Rolling out restarts for: ${changed_deploys[*]}"
  k3s_exec kubectl rollout restart "${changed_deploys[@]}" -n platform
  _phase "wait for pods"
  echo "Waiting for pods..."
  for d in "${changed_deploys[@]}"; do
    k3s_exec kubectl rollout status "$d" -n platform --timeout=120s
  done
  _phase_summary
  echo ""
  cmd_status
}

cmd_logs() {
  local target="${1:-}"
  if [[ -n "$target" ]]; then
    k3s_exec kubectl logs -f --tail=100 -l "app=${target}" -n platform 2>/dev/null || \
      k3s_exec kubectl logs -f --tail=100 -l "app=${target}" -n mail 2>/dev/null || \
      echo "No pods found for app=${target}"
  else
    k3s_exec kubectl logs -f --tail=50 -n platform --all-containers=true --max-log-requests=20
  fi
}

cmd_status() {
  local base="${PLATFORM_BASE_DOMAIN}"
  echo "════════════════════════════════════════════════"
  echo "  Local Stack — apex ${base}"
  echo "════════════════════════════════════════════════"
  echo ""
  echo "  Platform pods:"
  k3s_exec kubectl get pods -n platform -o wide 2>/dev/null | sed 's/^/    /' || echo "    (none)"
  echo ""

  # Detect mode
  local api_replicas
  api_replicas=$(k3s_exec kubectl get deploy platform-api -n platform -o jsonpath='{.spec.replicas}' 2>/dev/null || echo "0")
  if [[ "$api_replicas" == "0" ]]; then
    echo "  Mode: fast-dev (apps on host)"
    echo ""
    echo "  Infra endpoints:"
    echo "    PostgreSQL:     postgres.${base}:${PORT_DB}"
    echo "    Redis:          redis.${base}:${PORT_REDIS}"
    echo "    Dex OIDC:       https://dex.${base}:${PORT_INGRESS_HTTPS}/dex"
  else
    echo "  Mode: integration (all pods in k3s)"
    echo ""
    echo "  Endpoints:"
    echo "    Admin Panel:    http://admin.${base}:${PORT_INGRESS_HTTP}  (https on :${PORT_INGRESS_HTTPS})"
    echo "    Client Panel:   http://tenant.${base}:${PORT_INGRESS_HTTP}  (https on :${PORT_INGRESS_HTTPS})"
    echo "    PostgreSQL:     postgres.${base}:${PORT_DB}"
    echo "    Redis:          redis.${base}:${PORT_REDIS}"
    echo "    Dex OIDC:       https://dex.${base}:${PORT_INGRESS_HTTPS}/dex"
  fi

  echo "    k3s API:        https://${DIND_INTERNAL_HOST}:${PORT_K3S_API}  (internal, cert SAN = ${DIND_INTERNAL_HOST})"
  echo ""

  # Show mail/webmail/sftp if deployed
  if k3s_exec kubectl get ns mail >/dev/null 2>&1; then
    local mail_pods
    mail_pods=$(k3s_exec kubectl get pods -n mail --no-headers 2>/dev/null | wc -l)
    if (( mail_pods > 0 )); then
      echo "  Mail server:"
      echo "    SMTP:           mail.${base}:${PORT_MAIL_SMTP}"
      echo "    Submission:     mail.${base}:${PORT_MAIL_SUBMISSION}"
      echo "    IMAP:           mail.${base}:${PORT_MAIL_IMAP}"
      echo "    IMAPS:          mail.${base}:${PORT_MAIL_IMAPS}"
      echo "    Webmail:        https://webmail.${base}:${PORT_INGRESS_HTTPS}"
      echo ""
    fi
  fi

  echo "  Login: admin@insula.host / admin"
  echo "════════════════════════════════════════════════"
}

cmd_k3s_shell() {
  docker exec -it "$K3S_CONTAINER" /bin/sh
}

cmd_k3s_status() {
  echo "════════════════════════════════════════════════"
  echo "  k3s Cluster — ${DIND_INTERNAL_HOST}:${PORT_K3S_API}"
  echo "════════════════════════════════════════════════"
  echo ""
  compose ps k3s-server --format "table {{.Name}}\t{{.Status}}\t{{.Ports}}" 2>/dev/null || echo "  k3s not running"
  echo ""
  if k3s_exec kubectl get nodes --no-headers 2>/dev/null; then
    echo ""
    echo "  StorageClasses:"
    k3s_exec kubectl get sc --no-headers 2>/dev/null | sed 's/^/    /'
    echo ""
    echo "  All pods:"
    k3s_exec kubectl get pods -A --no-headers 2>/dev/null | sed 's/^/    /'
  else
    echo "  k3s cluster not ready"
  fi
  echo ""
  echo "  Shell: docker exec -it ${K3S_CONTAINER} /bin/sh"
  echo "════════════════════════════════════════════════"
}

# ─── Mail commands (Stalwart) ────────────────────────────────────────────────

# ─── Stalwart bootstrap/configure (DinD) ────────────────────────────────────
#
# WHY THIS EXISTS
#
# `mail-up` used to apply the overlay and stop, which left a Stalwart that
# LOOKS healthy (Deployment Available, Service + Endpoints populated) but is
# not usable:
#
#   · the `stalwart-bootstrap` Job ships `suspend: true` and nothing ever
#     unsuspended it, so serverHostname/defaultDomain were never set. A bare
#     `master` principal then resolves against Stalwart's built-in default
#     domain and every master-proxy auth fails
#     `NO [AUTHENTICATIONFAILED] localhost.local`;
#   · Stalwart came up with only its DEFAULT listeners — smtp/25,
#     submissions/465, imaps/993, pop3s/995, sieve/4190, https/443, http/8080.
#     There was NO plaintext imap/143, NO submission/587 and NO http-acme/80,
#     because bootstrap.sh says outright that those three "are ONLY created by
#     configure_stalwart_full's JMAP calls".
#
# A declared containerPort is not proof anything is bound: `kubectl get
# endpoints` happily listed :143 while connections were refused. That cost
# real debugging time (mailbox-migration E2E, PR #346).
#
# Rather than reimplement the sequence — which would drift from the real
# thing — this reuses bootstrap.sh's own `bootstrap_stalwart_v016()`. That
# function is idempotent by design (a three-state auth probe: fully
# configured → skip, Job ran but configure pending → configure only, both
# 401 → full bootstrap), so re-running `mail-up` is cheap and safe.
#
# bootstrap.sh is explicitly sourceable ("Sourced invocations ... should NOT
# trigger the full bootstrap path"), but sourcing it has two side effects we
# must neutralise, hence the subshell:
#   1. it runs `set -euo pipefail` — isolated to the subshell;
#   2. it parses "$@" at the top level and then `set --` the remainder, which
#      would eat local.sh's own arguments — so we clear "$@" before sourcing.
#
# It drives the cluster through bootstrap.sh's `kctl`, i.e. a HOST-side
# `kubectl --kubeconfig`, not `docker exec`. DinD's k3s API is published on
# ${PORT_K3S_API} with the serving cert's SAN set to ${DOCKER_HOST_NAME}, so a
# kubeconfig with the server rewritten to that address works from here.
_configure_stalwart() {
  local bootstrap="${SCRIPT_DIR}/bootstrap.sh"
  if [[ ! -r "$bootstrap" ]]; then
    echo "  ⊘ ${bootstrap} not readable — skipping Stalwart configure." >&2
    return 0
  fi
  if ! command -v kubectl >/dev/null 2>&1; then
    echo "  ⊘ kubectl not on PATH — skipping Stalwart configure."
    echo "    Stalwart will have NO imap/143, submission/587 or http-acme/80"
    echo "    listener, and its bootstrap Job stays suspended. Install kubectl"
    echo "    and re-run './scripts/local.sh mail-up' to finish the job."
    return 0
  fi

  # NOTE: no `trap ... RETURN` here. Under `set -u` the trap body runs after
  # the function's locals are torn down, so referencing $kubeconfig from it
  # aborts local.sh with "kubeconfig: unbound variable". Single exit point +
  # explicit cleanup instead — /tmp leftovers pin node RAM, so this must not
  # be best-effort.
  local kubeconfig rc=0
  kubeconfig="$(mktemp -t local-k3s-kubeconfig.XXXXXX)" || return 0

  if ! docker exec "$K3S_CONTAINER" cat /etc/rancher/k3s/k3s.yaml 2>/dev/null \
      | sed -E "s|server: https://[^:]+:6443|server: https://${DOCKER_HOST_NAME}:${PORT_K3S_API}|" \
      > "$kubeconfig" || [[ ! -s "$kubeconfig" ]]; then
    echo "  ⊘ could not read k3s.yaml from ${K3S_CONTAINER} — skipping Stalwart configure." >&2
  elif ! KUBECONFIG="$kubeconfig" kubectl get nodes >/dev/null 2>&1; then
    echo "  ⊘ host kubectl cannot reach ${DOCKER_HOST_NAME}:${PORT_K3S_API} — skipping Stalwart configure." >&2
    echo "    (The k3s serving cert's SAN must cover ${DOCKER_HOST_NAME}.)" >&2
  else
    echo ""
    echo "Configuring Stalwart (bootstrap Job + JMAP listeners/settings)..."
    # Subshell: `set --` clears the args bootstrap.sh would otherwise parse
    # at its top level, and its `set -euo pipefail` cannot leak back here.
    (
      set --
      # shellcheck source=/dev/null
      source "$bootstrap"
      PLATFORM_DOMAIN="${PLATFORM_BASE_DOMAIN}"
      KUBECONFIG="$kubeconfig"
      export KUBECONFIG
      # Point ACME at Let's Encrypt STAGING. A local stack is torn down and
      # rebuilt constantly, and each configure run registers an ACME account;
      # doing that against production LE burns real new-account rate limits
      # for no benefit, since a cert can never be issued for a host that only
      # resolves in the developer's /etc/hosts. Override in .env.local.
      STALWART_ACME_DIRECTORY="${STALWART_ACME_DIRECTORY:-https://acme-staging-v02.api.letsencrypt.org/directory}"
      export STALWART_ACME_DIRECTORY
      bootstrap_stalwart_v016
    ) || rc=$?
    if (( rc != 0 )); then
      echo "  ⊘ Stalwart configure returned ${rc} — see above." >&2
    fi

    # EXPECTED on a local apex: configure_stalwart_full() aborts at its ACME
    # step. Let's Encrypt validates the contact email's domain at
    # account-create time and refuses reserved TLDs, so the derived
    # hostmaster@<apex> (…@insula.host) is rejected. bootstrap.sh
    # treats that as fatal ON PURPOSE — silently skipping ACME would ship a
    # certless mail server — and that is the correct production behaviour, so
    # it is left exactly as it is.
    #
    # The catch is that ACME is step 5 of 8 and the NETWORK LISTENERS are
    # step 7, so the abort leaves Stalwart with only its built-in defaults
    # (smtp/25, submissions/465, imaps/993, pop3s/995, sieve/4190, https/443,
    # http/8080) and NO plaintext imap/143, submission/587 or http-acme/80.
    # Everything before ACME (SystemSettings, Jmap/Imap/Email limits, spam
    # retention, CORS, DKIM) has already been applied by then.
    #
    # So we finish the job locally: create just those three listeners.
    _ensure_stalwart_listeners
  fi

  rm -f "$kubeconfig"
  return 0
}

# Create the three listeners configure_stalwart_full() would have made, for
# local stacks where it cannot get that far (see _configure_stalwart).
#
# DRIFT WARNING: these definitions MIRROR bootstrap.sh's step 7 (search
# `x:NetworkListener/set`). They are duplicated deliberately — the operator's
# call was to leave bootstrap.sh untouched rather than add an
# ACME-skip flag, since that would change mail cert strategy. If bootstrap.sh's
# listener shapes change, change them here too.
_ensure_stalwart_listeners() {
  local pod admin_pw acct existing create=""
  pod=$(k3s_exec kubectl -n mail get pod -l app=stalwart-mail \
    -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
  admin_pw=$(k3s_exec kubectl -n mail get secret stalwart-admin-creds \
    -o jsonpath='{.data.adminPassword}' 2>/dev/null | base64 -d)
  if [[ -z "$pod" || -z "$admin_pw" ]]; then
    echo "  ⊘ cannot reach Stalwart to check listeners — skipping." >&2
    return 0
  fi

  # NOTE: the JMAP body goes in `curl -d`, NOT on stdin. Piping it through
  # `kubectl exec -i` yields `{"type":"...notRequest","status":400}`, which
  # reads like a schema error and is not one.
  _sw_jmap() {
    k3s_exec kubectl -n mail exec "$pod" -c stalwart -- \
      curl -sS -u "admin:${admin_pw}" --max-time 15 \
      -H 'Content-Type: application/json' -X POST -d "$1" \
      http://127.0.0.1:8080/jmap/ 2>/dev/null
  }

  acct=$(k3s_exec kubectl -n mail exec "$pod" -c stalwart -- \
    curl -sS -u "admin:${admin_pw}" --max-time 10 \
    http://127.0.0.1:8080/jmap/session 2>/dev/null \
    | python3 -c 'import sys,json
try:
    d=json.load(sys.stdin); pa=d.get("primaryAccounts",{})
    print(pa.get("urn:stalwart:jmap","") or next(iter(pa.values()),""))
except Exception: pass' 2>/dev/null)
  if [[ -z "$acct" ]]; then
    echo "  ⊘ could not resolve Stalwart accountId — skipping listener check." >&2
    return 0
  fi

  existing=$(_sw_jmap "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:NetworkListener/get\",{\"accountId\":\"${acct}\",\"ids\":null},\"c0\"]]}" \
    | python3 -c 'import sys,json
try:
    d=json.load(sys.stdin)
    print(",".join(x.get("name","") for x in d["methodResponses"][0][1].get("list",[])))
except Exception: pass' 2>/dev/null)

  case ",${existing}," in *,http-acme,*) ;; *)
    create="${create}\"http-acme\":{\"name\":\"http-acme\",\"bind\":{\"[::]:80\":true},\"protocol\":\"http\",\"tlsImplicit\":false,\"useTls\":false}," ;;
  esac
  case ",${existing}," in *,submission,*) ;; *)
    create="${create}\"submission\":{\"name\":\"submission\",\"bind\":{\"[::]:587\":true},\"protocol\":\"smtp\",\"tlsImplicit\":false}," ;;
  esac
  case ",${existing}," in *,imap,*) ;; *)
    create="${create}\"imap\":{\"name\":\"imap\",\"bind\":{\"[::]:143\":true},\"protocol\":\"imap\",\"tlsImplicit\":false}," ;;
  esac

  if [[ -z "$create" ]]; then
    echo "  Stalwart listeners already present (imap/143, submission/587, http-acme/80)."
    return 0
  fi

  echo "  Creating missing Stalwart listeners (have: ${existing:-none})..."
  _sw_jmap "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:NetworkListener/set\",{\"accountId\":\"${acct}\",\"create\":{${create%,}}},\"c0\"]]}" >/dev/null

  # Listeners only bind on start, so the pod has to come back. Delete the pod
  # and let the ReplicaSet recreate it — never `rollout restart`, which a
  # Flux-managed cluster treats as drift (harmless here, wrong habit).
  echo "  Restarting Stalwart so the new listeners bind..."
  k3s_exec kubectl -n mail delete pod "$pod" --wait=false >/dev/null 2>&1
  # Wait for the OLD pod to actually go before checking Availability: the
  # Deployment still reports Available while the terminating pod lingers, so
  # a bare `wait --for=condition=Available` returns instantly and we would
  # report success against a Stalwart that has not restarted yet.
  k3s_exec kubectl -n mail wait --for=delete "pod/$pod" --timeout=120s >/dev/null 2>&1
  k3s_exec kubectl -n mail rollout status deployment/stalwart-mail --timeout=180s >/dev/null 2>&1 \
    && echo "  Stalwart back up with imap/143, submission/587 and http-acme/80." \
    || echo "  ⊘ Stalwart did not return within 180s — check 'local.sh mail-status'." >&2
  return 0
}

cmd_mail_up() {
  # M13: mail-up now deploys Stalwart 0.16 (stalwart-mail overlay).
  # The 0.15 overlay (overlays/dind/stalwart/) was removed in M13.
  # To remove any remaining 0.15 resources, run:
  #   ./scripts/cutover-stalwart-v015-to-v016.sh
  echo "Deploying Stalwart 0.16 mail server..."
  _ensure_k3s_running
  _sync_manifests
  # Stalwart's admin/recovery credential must exist BEFORE the overlay is
  # applied — the pod reads it at startup and a fresh RocksDB initialises its
  # admin principal from it. Creating it afterwards leaves Stalwart with a
  # credential nobody holds: every management call 401s, and the bootstrap Job
  # reports the misleading "could not reach .../jmap/session" (its `curl -sf`
  # cannot distinguish 401 from unreachable). bootstrap.sh orders it this way
  # on real installs; `mail-up` used to rely on `up` having run the helper,
  # which is false after a `mail-down` (that deletes the namespace's Secrets).
  # The helper is idempotent — an existing Secret is left untouched.
  _generate_stalwart_secret
  _dind_render_apply /tmp/k8s-sync/overlays/dind/stalwart-mail stalwart-mail
  echo ""
  echo "Waiting for Stalwart 0.16 pod (up to 3 minutes)..."
  # Wait on the Deployment, not a pod label: the earlier pod selector
  # (`app.kubernetes.io/name`, which no stalwart pod carries) matched
  # nothing, so kubectl wait errored immediately with "no matching
  # resources found" on every run — and even a correct pod label races
  # the ReplicaSet creating the pod. The Deployment object exists the
  # moment apply returns.
  k3s_exec kubectl wait --for=condition=Available deployment/stalwart-mail \
    -n mail --timeout=180s || {
    echo "Pod not ready within 3 minutes. Recent events:"
    k3s_exec kubectl get events -n mail --sort-by=.lastTimestamp | tail -20
    echo ""
    echo "Check Stalwart RocksDB PVC is bound:"
    k3s_exec kubectl -n mail get pvc mail-stack-data 2>/dev/null || true
    return 1
  }

  # A Available Deployment is NOT a usable mail server — see _configure_stalwart.
  _configure_stalwart

  echo ""
  cmd_mail_status
  echo ""
  echo "════════════════════════════════════════════════"
  echo "  Stalwart 0.16 web-admin"
  echo "════════════════════════════════════════════════"
  echo "  URL: https://mail16-admin.insula.host:${PORT_INGRESS_HTTPS}/"
  echo ""
  echo "  Add this line to /etc/hosts (once) so your browser resolves it:"
  echo ""
  echo "    127.0.0.1  mail16-admin.insula.host"
  echo ""
  echo "  The subdomain is gated by the platform_session cookie."
  echo "════════════════════════════════════════════════"
}

# mail16-up: alias for mail-up (for backward compat with any scripts that
# used the pre-M13 separate command name).
cmd_mail16_up() { cmd_mail_up "$@"; }

cmd_mail_down() {
  _sync_manifests
  k3s_exec kubectl delete -k /tmp/k8s-sync/overlays/dind/stalwart-mail --ignore-not-found=true
}

cmd_mail_status() {
  echo "════════════════════════════════════════════════"
  echo "  Stalwart Mail Server"
  echo "════════════════════════════════════════════════"
  echo ""
  if ! k3s_exec kubectl get ns mail >/dev/null 2>&1; then
    echo "  Not deployed. Run: ./scripts/local.sh mail-up"
    return
  fi
  echo "  Pods:"
  k3s_exec kubectl get pods -n mail -o wide 2>/dev/null | sed 's/^/    /'
  echo ""
  local mail_host="mail.${PLATFORM_BASE_DOMAIN}"
  echo "  Endpoints:"
  echo "    SMTP:       ${mail_host}:${PORT_MAIL_SMTP}"
  echo "    Submission: ${mail_host}:${PORT_MAIL_SUBMISSION}"
  echo "    IMAP:       ${mail_host}:${PORT_MAIL_IMAP}"
  echo "    IMAPS:      ${mail_host}:${PORT_MAIL_IMAPS}"
  echo "════════════════════════════════════════════════"
}

cmd_mail_logs() {
  k3s_exec kubectl logs -n mail -l app=stalwart-mail --tail=100 -f
}

cmd_mail_test() {
  local mail_host="mail.${PLATFORM_BASE_DOMAIN}"
  echo "Running mail test against ${mail_host}:${PORT_MAIL_SUBMISSION}..."
  echo ""
  echo "TCP probes:"
  for port_var in PORT_MAIL_SMTP PORT_MAIL_SUBMISSION PORT_MAIL_IMAP PORT_MAIL_IMAPS; do
    local port="${!port_var}"
    if (echo > "/dev/tcp/${mail_host}/${port}") >/dev/null 2>&1; then
      echo "  ✓ ${mail_host}:${port} reachable"
    else
      echo "  ✗ ${mail_host}:${port} NOT reachable"
    fi
  done
}

# ─── Webmail commands (Roundcube) ────────────────────────────────────────────

# Create the roundcube Postgres role + database on the CNPG primary,
# idempotently, with the password Roundcube actually uses (read from the
# applied mail-secrets so the two can never drift). This is the local
# equivalent of bootstrap.sh's create_roundcube_db(): post the M14 CNPG
# migration there is otherwise NO deterministic path that seeds this role
# locally — the old postgres-initdb script only ran against the retired
# standalone Postgres, and the in-cluster roundcube-db-reconciler only
# converges on a 5-min tick (and only once mail-secrets exists), so a
# fresh `webmail-up` + immediate login raced to a "password
# authentication failed" 500. Found during the app-pw spike.
_ensure_roundcube_db() {
  local pw
  pw=$(k3s_exec kubectl -n mail get secret mail-secrets \
    -o jsonpath='{.data.ROUNDCUBEMAIL_DB_PASSWORD}' 2>/dev/null | base64 -d || true)
  if [ -z "$pw" ]; then
    echo "  ⚠ mail-secrets.ROUNDCUBEMAIL_DB_PASSWORD not found — run mail-up first; skipping roundcube DB seed."
    return 0
  fi
  local psql="kubectl -n platform exec system-db-1 -c postgres -- psql -U postgres -tAX"
  # Role: create-or-realign password (idempotent). The dev password has
  # no single quotes, so a single-quoted SQL literal is safe here.
  if ! k3s_exec $psql -c "DO \$do\$ BEGIN
      IF EXISTS (SELECT FROM pg_roles WHERE rolname='roundcube') THEN
        ALTER ROLE roundcube LOGIN PASSWORD '${pw}';
      ELSE
        CREATE ROLE roundcube LOGIN PASSWORD '${pw}';
      END IF;
    END \$do\$;" >/dev/null 2>&1; then
    echo "  ⚠ roundcube role seed failed (non-fatal — the in-cluster reconciler retries)."
    return 0
  fi
  # Database: CREATE DATABASE can't run in a transaction or with IF NOT
  # EXISTS, so gate it on a separate existence probe.
  if ! k3s_exec $psql -c "SELECT 1 FROM pg_database WHERE datname='roundcube'" 2>/dev/null | grep -q 1; then
    k3s_exec $psql -c "CREATE DATABASE roundcube OWNER roundcube" >/dev/null 2>&1 || true
  fi
  k3s_exec $psql -c "GRANT ALL PRIVILEGES ON DATABASE roundcube TO roundcube" >/dev/null 2>&1 || true
  echo "  ✓ roundcube Postgres role + database ensured."
}

cmd_webmail_up() {
  echo "Deploying Roundcube webmail..."
  _ensure_k3s_running
  _sync_manifests
  # Seed the roundcube role/db BEFORE the pod waits — the password auth
  # path must be ready the moment Roundcube serves its first request.
  _ensure_roundcube_db
  _dind_render_apply /tmp/k8s-sync/overlays/dind/roundcube roundcube
  echo ""
  echo "Waiting for Roundcube pod (up to 3 minutes)..."
  k3s_exec kubectl wait --for=condition=Ready pod -l app=roundcube -n mail --timeout=180s || {
    echo "Roundcube not ready. Logs:"
    k3s_exec kubectl logs -l app=roundcube -n mail --tail=30 || true
    return 1
  }
  echo ""
  cmd_webmail_status
}

cmd_webmail_down() {
  _sync_manifests
  k3s_exec kubectl delete -k /tmp/k8s-sync/overlays/dind/roundcube --ignore-not-found=true
}

cmd_webmail_status() {
  echo "════════════════════════════════════════════════"
  echo "  Roundcube Webmail"
  echo "════════════════════════════════════════════════"
  echo ""
  echo "  Pod:"
  k3s_exec kubectl get pods -n mail -l app=roundcube -o wide 2>/dev/null | sed 's/^/    /'
  echo ""
  echo "  Endpoint: https://webmail.${PLATFORM_BASE_DOMAIN}:${PORT_INGRESS_HTTPS}/"
  echo "════════════════════════════════════════════════"
}

cmd_webmail_logs() {
  k3s_exec kubectl logs -n mail -l app=roundcube --tail=100 -f
}

# ─── Bulwark webmail commands (JMAP-native, ADR-039) ────────────────────────

# Render the dev/bulwark overlay through kustomize → sed-substitute
# Collapse Flux postBuild escapes the way real clusters do. Flux's
# envsubst rewrites `$${` → `${` (and `$$$${` → `$${`) during overlay
# substitution; plain `kubectl apply -k` / raw kustomize output keeps
# them doubled, so shells inside ConfigMap scripts expand `$$` to the
# PID at runtime — the backup-rclone-shim launcher crashlooped with
# GOMEMLIMIT="7{GOMEMLIMIT:-200MiB}" exactly this way.
# Every dind apply path that consumes Flux-authored manifests MUST run
# its rendered stream through this.
_collapse_flux_escapes() {
  printf '%s' "$1" | sed 's|\$\$\$\${|__FLUXESC__|g; s|\$\${|${|g; s|__FLUXESC__|$${|g'
}

# Render a dind kustomize path the way Flux renders it on real clusters
# (kustomize build → ${DOMAIN} substitution → Flux-escape collapse),
# then apply. Use this instead of raw `kubectl apply -k` for any
# Flux-authored overlay.
_dind_render_apply() {
  local kpath="$1"
  local staged_name="$2"
  local rendered
  rendered=$(k3s_exec kubectl kustomize "$kpath" 2>&1) || {
    echo "  kustomize build failed for $kpath:"
    echo "$rendered" | sed 's/^/    /'
    return 1
  }
  rendered=$(echo "$rendered" | sed "s|\${DOMAIN}|${PLATFORM_BASE_DOMAIN}|g")
  rendered=$(_collapse_flux_escapes "$rendered")
  local staged="${PROJECT_DIR}/.local.${staged_name}-rendered.yaml"
  echo "$rendered" > "$staged"
  docker cp "$staged" "${K3S_CONTAINER}:/tmp/${staged_name}-rendered.yaml" >/dev/null
  k3s_exec kubectl apply -f "/tmp/${staged_name}-rendered.yaml"
  local rc=$?
  rm -f "$staged"
  return $rc
}

# ${DOMAIN} → apply. Same pattern as _apply_dev_overlay but scoped to
# the bulwark stack so we don't touch the rest of the platform.
_bulwark_render_apply() {
  local action="$1"  # "apply" or "delete"
  local rendered
  rendered=$(k3s_exec kubectl kustomize /tmp/k8s-sync/overlays/dind/bulwark) || {
    echo "  kustomize build failed"; return 1; }
  rendered=$(echo "$rendered" | sed "s|\${DOMAIN}|${PLATFORM_BASE_DOMAIN}|g")
  # Manifests escape $${VAR} for Flux postBuild envsubst (so Flux
  # doesn't try to resolve JS template literals as substitution
  # variables). Collapse them the way Flux does on real clusters.
  rendered=$(_collapse_flux_escapes "$rendered")
  local staged="${PROJECT_DIR}/.local.bulwark-rendered.yaml"
  echo "$rendered" > "$staged"
  docker cp "$staged" "${K3S_CONTAINER}:/tmp/bulwark-rendered.yaml" >/dev/null
  if [[ "$action" == "delete" ]]; then
    k3s_exec kubectl delete -f /tmp/bulwark-rendered.yaml --ignore-not-found=true 2>&1 | sed 's/^/  /'
  else
    k3s_exec kubectl apply -f /tmp/bulwark-rendered.yaml | sed 's/^/  /'
  fi
  rm -f "$staged"
}

cmd_bulwark_up() {
  echo "Deploying Bulwark webmail (JMAP-native, ADR-039)..."
  _ensure_k3s_running
  _sync_manifests
  _bulwark_render_apply apply
  echo ""
  echo "Waiting for Bulwark pod + rewriter sidecar (up to 3 minutes)..."
  k3s_exec kubectl wait --for=condition=Ready pod -l app=bulwark -n mail --timeout=180s || {
    echo "Bulwark not ready. Logs:"
    k3s_exec kubectl logs -l app=bulwark -n mail --tail=30 || true
    return 1
  }
  k3s_exec kubectl wait --for=condition=Ready pod -l app=stalwart-url-rewriter -n mail --timeout=60s || true
  echo ""
  cmd_bulwark_status
}

cmd_bulwark_down() {
  _sync_manifests
  _bulwark_render_apply delete
}

cmd_bulwark_status() {
  echo "════════════════════════════════════════════════"
  echo "  Bulwark Webmail"
  echo "════════════════════════════════════════════════"
  echo ""
  echo "  Pods:"
  k3s_exec kubectl get pods -n mail -l 'app in (bulwark,stalwart-url-rewriter)' -o wide 2>/dev/null | sed 's/^/    /'
  echo ""
  echo "  Endpoints:"
  echo "    Webmail:  https://bulwark.${PLATFORM_BASE_DOMAIN}:${PORT_INGRESS_HTTPS}/"
  echo "    Stalwart: https://stalwart.${PLATFORM_BASE_DOMAIN}:${PORT_INGRESS_HTTPS}/admin/"
  echo ""
  echo "  Admin password (Bulwark /admin/):"
  echo "    kubectl get secret bulwark-secrets -n mail -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d"
  echo "════════════════════════════════════════════════"
}

cmd_bulwark_logs() {
  k3s_exec kubectl logs -n mail -l app=bulwark --tail=100 -f
}

# ─── SFTP Gateway commands ──────────────────────────────────────────────────

_sftp_ensure_host_key() {
  if ! k3s_exec kubectl get secret sftp-host-keys -n platform-system >/dev/null 2>&1; then
    echo "  Generating SSH host key..."
    local tmpdir
    tmpdir=$(mktemp -d)
    ssh-keygen -t ed25519 -N "" -f "$tmpdir/ssh_host_ed25519_key" -q
    docker cp "$tmpdir/ssh_host_ed25519_key" "${K3S_CONTAINER}:/tmp/sftp-hostkey"
    k3s_exec kubectl create namespace platform-system 2>/dev/null || true
    k3s_exec kubectl create secret generic sftp-host-keys \
      --from-file=ssh_host_ed25519_key=/tmp/sftp-hostkey \
      -n platform-system
    rm -rf "$tmpdir"
    echo "  SSH host key Secret created"
  fi
}

_sftp_ensure_tls_cert() {
  if ! k3s_exec kubectl get certificate sftp-gateway-tls -n platform-system >/dev/null 2>&1; then
    echo "  Creating FTPS TLS certificate..."
    docker exec "$K3S_CONTAINER" sh -c 'cat > /tmp/sftp-tls-cert.yaml <<EOF
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: sftp-gateway-tls
  namespace: platform-system
spec:
  secretName: sftp-tls-certs
  issuerRef:
    name: local-ca-issuer
    kind: ClusterIssuer
  dnsNames:
    - sftp.insula.host
  duration: 8760h
  # A third of the ISSUED lifetime, whatever the CA chose (backend certificates/renewal-policy.ts).
  renewBeforePercentage: 33
EOF
kubectl apply -f /tmp/sftp-tls-cert.yaml'
    k3s_exec kubectl wait --for=condition=Ready certificate/sftp-gateway-tls \
      -n platform-system --timeout=60s 2>/dev/null || echo "  Certificate not ready yet"
  fi
}

cmd_sftp_up() {
  echo "Deploying SFTP gateway..."
  _ensure_k3s_running

  k3s_exec kubectl create namespace platform-system 2>/dev/null || true
  _sftp_ensure_host_key
  _sftp_ensure_tls_cert

  # Build and import sftp-gateway image
  echo "  Building sftp-gateway image..."
  if [[ -d "${PROJECT_DIR}/images/sftp-gateway" ]]; then
    _build_and_import "sftp-gateway" "images/sftp-gateway" "images/sftp-gateway/Dockerfile"
    docker tag "hosting-platform/sftp-gateway:local" \
      "ghcr.io/insulahq/insula/sftp-gateway:latest"
    docker save "ghcr.io/insulahq/insula/sftp-gateway:latest" \
      | docker exec -i "$K3S_CONTAINER" ctr images import - >/dev/null 2>&1
  fi

  _sync_manifests
  k3s_exec kubectl apply -f /tmp/k8s-sync/base/sftp-gateway.yaml
  k3s_exec kubectl apply -f /tmp/k8s-sync/base/sftp-gateway-netpol.yaml 2>/dev/null || true

  echo ""
  echo "Waiting for SFTP gateway pod..."
  k3s_exec kubectl rollout status deployment/sftp-gateway -n platform-system --timeout=60s || {
    echo "Pod not ready. Events:"
    k3s_exec kubectl get events -n platform-system --sort-by=.lastTimestamp | tail -10
    return 1
  }
  echo ""
  cmd_sftp_status
}

cmd_sftp_down() {
  _sync_manifests
  k3s_exec kubectl delete -f /tmp/k8s-sync/base/sftp-gateway.yaml --ignore-not-found=true
  k3s_exec kubectl delete -f /tmp/k8s-sync/base/sftp-gateway-netpol.yaml --ignore-not-found=true
}

cmd_sftp_status() {
  echo "════════════════════════════════════════════════"
  echo "  SFTP Gateway"
  echo "════════════════════════════════════════════════"
  echo ""
  echo "  Pod:"
  k3s_exec kubectl get pods -n platform-system -l app=sftp-gateway -o wide 2>/dev/null | sed 's/^/    /'
  echo ""
  echo "  Endpoint: sftp.${PLATFORM_BASE_DOMAIN}:${PORT_SFTP}"
  echo "════════════════════════════════════════════════"
}

# ─── S3 (versitygw) ───────────────────────────────────────────────────
#
# Dev-only S3 backend for the backup-target and streaming snapshot E2E
# paths: versitygw's posix backend, the same server as the VM lab's S3.
# Not deployed by default (not every dev session needs one). Use
# `./scripts/local.sh s3-up` to opt in; the old minio-* names still work.

cmd_s3_up() {
  echo "Deploying dev S3 (versitygw, for backup-target and snapshot E2E)..."
  # Copy manifest into the k3s container then apply — same pattern as
  # cmd_up / cmd_mail_up (manifests are not visible inside the DinD
  # container's filesystem otherwise).
  docker cp "${PROJECT_DIR}/k8s/dev/s3/s3.yaml" "${K3S_CONTAINER}:/tmp/s3.yaml" >/dev/null
  # A Job's pod template is immutable and a failed one never completes: start
  # the bucket Job afresh on every run (the buckets survive; mkdir is idempotent).
  k3s_exec kubectl delete job s3-init -n dev-s3 --ignore-not-found >/dev/null
  k3s_exec kubectl apply -f /tmp/s3.yaml >/dev/null
  k3s_exec kubectl wait --for=condition=available --timeout=90s -n dev-s3 deploy/s3
  k3s_exec kubectl wait --for=condition=complete --timeout=120s -n dev-s3 job/s3-init
  echo ""
  echo "dev S3 deployed."
  echo "  S3 endpoint (cluster-internal): http://s3.dev-s3.svc.cluster.local:9000 (path-style)"
  echo "  Access key: s3-dev-access-key"
  echo "  Secret key: s3-dev-secret-key"
  echo "  Buckets:    snapshots, system-backups"
  echo ""
  echo "Next: configure /settings/backups with these credentials, then assign"
  echo "      tenant_snapshot class to it via /settings/snapshot-classes."
}

cmd_s3_down() {
  echo "Removing dev S3..."
  k3s_exec kubectl delete namespace dev-s3 --ignore-not-found
  # The MinIO fixture this replaced, on a stack that still runs it.
  k3s_exec kubectl delete namespace dev-minio --ignore-not-found
}

cmd_s3_status() {
  echo "════════════════════════════════════════════════"
  echo "  dev S3 (versitygw)"
  echo "════════════════════════════════════════════════"
  k3s_exec kubectl get pods -n dev-s3 2>/dev/null | sed 's/^/    /' || echo "  Not deployed. Run: ./scripts/local.sh s3-up"
  echo ""
  # The posix backend keeps each bucket as a directory and each object as a
  # file, so the data directory is the bucket listing (its own state lives in
  # dot-directories: .sgwtmp staging, .vgwlocks).
  k3s_exec kubectl exec -n dev-s3 deploy/s3 -- sh -c \
    'cd /data && du -sh -- * 2>/dev/null; find . -type f -not -path "./.*" | head -20' \
    2>/dev/null | sed 's/^/    /' || true
  echo "════════════════════════════════════════════════"
}

# ─── samba (snapshot-storage overhaul, CIFS target) ───────────────────
#
# Dev-only SMB server so the CIFS streaming + Phase 11 read paths can
# be exercised end-to-end. Same opt-in shape as s3-up.

cmd_samba_up() {
  echo "Deploying dev samba (CIFS/SMB backend for snapshot E2E)..."
  docker cp "${PROJECT_DIR}/k8s/dev/samba/samba.yaml" "${K3S_CONTAINER}:/tmp/samba.yaml" >/dev/null
  k3s_exec kubectl apply -f /tmp/samba.yaml >/dev/null
  k3s_exec kubectl wait --for=condition=available --timeout=60s -n dev-samba deploy/samba
  echo ""
  echo "samba deployed."
  echo "  SMB endpoint (cluster-internal): samba.dev-samba.svc.cluster.local:445"
  echo "  Share: snapshots  (writable, smb2/smb3)"
  echo "  User : smbtest"
  echo "  Pass : smb-dev-password-1234"
  echo ""
  echo "Next: configure /settings/backups with these credentials (storage_type=cifs),"
  echo "      then assign a snapshot class to it via /settings/snapshot-classes."
}

cmd_samba_down() {
  echo "Removing dev samba..."
  k3s_exec kubectl delete -f - --ignore-not-found < "${PROJECT_DIR}/k8s/dev/samba/samba.yaml" 2>/dev/null \
    || k3s_exec kubectl delete namespace dev-samba --ignore-not-found
}

cmd_samba_status() {
  echo "════════════════════════════════════════════════"
  echo "  samba (snapshot-storage CIFS target)"
  echo "════════════════════════════════════════════════"
  k3s_exec kubectl get pods -n dev-samba 2>/dev/null | sed 's/^/    /' || echo "  Not deployed. Run: ./scripts/local.sh samba-up"
  echo "════════════════════════════════════════════════"
}

# ─── sftp (snapshot-storage Phase 12.5, SSH target) ───────────────────
#
# Dev-only SFTP server so the SSH streaming + Phase 11 SSH read paths
# can be exercised end-to-end. Generates a fresh ed25519 keypair at
# deploy time and stashes BOTH halves so the harness can drive a
# round-trip via the platform-api.

cmd_sftp_dev_up() {
  echo "Deploying dev SFTP (SSH/SFTP backend for snapshot E2E)..."
  # Apply namespace first so the Secret can land in it.
  printf '%s\n' "apiVersion: v1" "kind: Namespace" "metadata: { name: dev-sftp, labels: { insula.host/env: dev } }" \
    | docker exec -i "${K3S_CONTAINER}" kubectl apply -f - >/dev/null
  # Generate a throwaway ed25519 keypair on the HOST (k3s container
  # is minimal and lacks ssh-keygen). The keys exist only in transit
  # — we read them out once, push to Secret, then delete the temp.
  local sftp_keydir
  sftp_keydir=$(mktemp -d)
  ssh-keygen -t ed25519 -N '' -C 'snapshot-e2e-dev' -f "${sftp_keydir}/key" >/dev/null
  local sftp_priv sftp_pub
  sftp_priv=$(cat "${sftp_keydir}/key")
  sftp_pub=$(cat "${sftp_keydir}/key.pub")
  rm -rf "${sftp_keydir}"

  # 2 Secrets: (a) authorized_keys (mounted into the sftp pod —
  # postStart copies it to ~/.ssh/), (b) ssh_key (readable by the
  # harness via kubectl get secret, to configure the backup target).
  # Use --dry-run + pipe-into-apply for idempotent re-create.
  docker exec "${K3S_CONTAINER}" kubectl create secret generic sftp-authorized-keys \
    --from-literal="authorized_keys=$sftp_pub" -n dev-sftp \
    --dry-run=client -o yaml | docker exec -i "${K3S_CONTAINER}" kubectl apply -f - >/dev/null
  docker exec "${K3S_CONTAINER}" kubectl create secret generic sftp-dev-key \
    --from-literal="ssh_key=$sftp_priv" --from-literal="ssh_pub=$sftp_pub" \
    -n dev-sftp --dry-run=client -o yaml | docker exec -i "${K3S_CONTAINER}" kubectl apply -f - >/dev/null

  docker cp "${PROJECT_DIR}/k8s/dev/sftp/sftp.yaml" "${K3S_CONTAINER}:/tmp/sftp.yaml" >/dev/null
  k3s_exec kubectl apply -f /tmp/sftp.yaml >/dev/null
  k3s_exec kubectl wait --for=condition=available --timeout=60s -n dev-sftp deploy/sftp
  echo ""
  echo "SFTP deployed."
  echo "  SSH endpoint (cluster-internal): sftp.dev-sftp.svc.cluster.local:22"
  echo "  User: e2etest"
  echo "  Path: /speedtest"
  echo "  PEM key in Secret: dev-sftp/sftp-dev-key data.ssh_key (base64)"
  echo ""
  echo "Harness reads the PEM via:"
  echo "  kubectl get secret -n dev-sftp sftp-dev-key -o jsonpath='{.data.ssh_key}' | base64 -d"
}

cmd_sftp_dev_down() {
  echo "Removing dev SFTP..."
  k3s_exec kubectl delete namespace dev-sftp --ignore-not-found 2>&1 | tail -1
}

cmd_sftp_dev_status() {
  echo "════════════════════════════════════════════════"
  echo "  SFTP (snapshot-storage SSH target — Phase 12.5)"
  echo "════════════════════════════════════════════════"
  k3s_exec kubectl get pods -n dev-sftp 2>/dev/null | sed 's/^/    /' || echo "  Not deployed. Run: ./scripts/local.sh sftp-dev-up"
  echo "════════════════════════════════════════════════"
}

# ─── Help & dispatch ─────────────────────────────────────────────────────────

cmd_help() {
  # The whole comment header, however long the command list grows.
  awk 'NR < 4 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

# Preflight the external tools each verb needs BEFORE doing any work, so a
# missing tool fails instantly with an install one-liner instead of deep inside
# the k3s bringup (helm used to be discovered missing only after the docker
# builds + k3s start had already run —). kubectl is exec'd inside the
# k3s container, so the host doesn't need it.
case "${1:-help}" in
  help|-h|--help|"")            : ;;
  up|reset|rebuild)            require_cmds docker helm; require_docker_running ;;
  *)                            require_cmds docker; require_docker_running ;;
esac

case "${1:-help}" in
  up)             cmd_up ;;
  # dev mode is currently unwired — see the block comment at the top of this
  # file. The function is preserved in case we come back to it.
  # dev)          cmd_dev ;;
  down)           cmd_down ;;
  reset)          cmd_reset ;;
  rebuild)        cmd_rebuild ;;
  logs)           shift; cmd_logs "${1:-}" ;;
  status)         cmd_status ;;
  k3s-shell)      cmd_k3s_shell ;;
  k3s-status)     cmd_k3s_status ;;
  mail-up)        cmd_mail_up ;;
  mail-down)      cmd_mail_down ;;
  mail-status)    cmd_mail_status ;;
  mail-logs)      cmd_mail_logs ;;
  mail-test)      shift; cmd_mail_test "$@" ;;
  webmail-up)     cmd_webmail_up ;;
  webmail-down)   cmd_webmail_down ;;
  webmail-status) cmd_webmail_status ;;
  webmail-logs)   cmd_webmail_logs ;;
  bulwark-up)     cmd_bulwark_up ;;
  bulwark-down)   cmd_bulwark_down ;;
  bulwark-status) cmd_bulwark_status ;;
  bulwark-logs)   cmd_bulwark_logs ;;
  sftp-up)        cmd_sftp_up ;;
  sftp-down)      cmd_sftp_down ;;
  sftp-status)    cmd_sftp_status ;;
  s3-up|minio-up)         cmd_s3_up ;;
  s3-down|minio-down)     cmd_s3_down ;;
  s3-status|minio-status) cmd_s3_status ;;
  samba-up)       cmd_samba_up ;;
  samba-down)     cmd_samba_down ;;
  samba-status)   cmd_samba_status ;;
  sftp-dev-up)    cmd_sftp_dev_up ;;
  sftp-dev-down)  cmd_sftp_dev_down ;;
  sftp-dev-status) cmd_sftp_dev_status ;;
  help|-h)        cmd_help ;;
  *)              echo "Unknown command: $1"; cmd_help; exit 1 ;;
esac
