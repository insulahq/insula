#!/usr/bin/env bash
# description: Traefik starts exporting per-router request metrics (metrics.prometheus.addRoutersLabels); same chart, rolls the DaemonSet node by node.
# idempotent: the guard reads the LIVE DaemonSet args and the traefik namespace's insula.host/traefik-router-metrics-verified annotation; with the flag present and the annotation set it exits 0 after one kubectl call. With the flag present but unverified it only re-checks that every pod loaded its plugins. Runs on CONTROL-PLANE nodes only (helm needs the admin kubeconfig); a second server finds the first one's result and skips.
# allow-paths: none — operates solely on the cluster via helm + the node kubeconfig; helm's cache/config/data dirs are redirected to a private mktemp -d (PrivateTmp) and removed on EXIT, because ProtectHome=yes makes $HOME/.config unwritable.
# blocks-on-failure: no    # ADR-056: without router metrics the HTTPS availability rules subtract nothing and judge all traffic, as before; --atomic rolls a failed upgrade back; no later migration depends on this one.
# phase: before-services    # ADR-064: a values change under the running chart; the new release's monitoring config reads the metric when it arrives and reads nothing (subtracts nothing) before it.
# interrupts: ingress    # rolls the Traefik DaemonSet node by node: while a node's Traefik restarts, sites are unreachable through that node for a few seconds.
set -euo pipefail

# Backfills `metrics.prometheus.addRoutersLabels: true` onto EXISTING clusters.
# scripts/bootstrap.sh installs it on fresh clusters (TRAEFIKVALUES);
# ci-migration-coverage.sh requires this migration to accompany that change.
#
# WHY: the HTTPS availability rules (backend monitoring/rules.ts) leave out
# the 5xx of tenants already reported down — in a production server outage the
# dead server's tenants answered 503 to every request and "API availability —
# high error rate" paged twice on top of their own "workloads down". Traefik
# counts per-SERVICE metrics on each backend server's proxy, so a route with
# no ready backend answers its 503 without any per-service count; only the
# per-ROUTER counter sees it. The monitoring scrape config drops every router
# family but traefik_router_requests_total, and vmsingle keeps only its 5xx,
# summed per route — the cost is scrape size, not stored series.
#
# HOW: the release's own values, handed back whole with `-f` against the SAME
# chart version, plus the one key. Not `--reuse-values --set`: the
# forwardedHeaders.trustedIPs args that platform-api's cluster-trusted-proxies
# reconciler patches onto the LIVE DaemonSet would be rendered away, cutting
# trust back to loopback until the reconciler's next tick rolls Traefik a
# second time — they are carried from the live DaemonSet, as in
# 2026.12.1/0001. The values are dry-run first: a refusal changes nothing.
#
# Blast radius (by design): the DaemonSet rolls (maxUnavailable=1, no surge —
# hostPorts); ingress on each node blips for the seconds its pod restarts.
# The Traefik version does not change, so a pod that fails to load its
# plugins after the roll is reported, not rolled back: a rollback would start
# the same Traefik again.
#
# Budget (runner: 10 minutes): dry run 30s, upgrade 240s and --atomic's own
# rollback at most as long, plugin check 90s.

MIG="traefik-router-metrics"
FLAG="--metrics.prometheus.addRoutersLabels=true"
VERIFIED_ANNOTATION="insula.host/traefik-router-metrics-verified"
# Overridable for the clean-room test only; the runner's env carries neither.
KUBECONFIG_PATH="${HM_KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
PLUGIN_VERDICT_WAIT="${HM_PLUGIN_VERDICT_WAIT:-90}"

if [ -r "$KUBECONFIG_PATH" ]; then
  export KUBECONFIG="$KUBECONFIG_PATH"
else
  echo "${MIG}: no admin kubeconfig on this node (worker/least-priv) — skipping."
  exit 0
fi
command -v kubectl >/dev/null 2>&1 || { echo "${MIG}: kubectl not found on PATH — skipping." >&2; exit 0; }
command -v jq >/dev/null 2>&1 || { echo "${MIG}: jq not found on PATH — cannot carry the values safely." >&2; exit 1; }
if ! kubectl -n traefik get daemonset traefik >/dev/null 2>&1; then
  echo "${MIG}: no Traefik DaemonSet on this cluster — skipping."
  exit 0
fi

live_args="$(kubectl -n traefik get daemonset traefik -o json \
  | jq -c '[.spec.template.spec.containers[] | select(.name == "traefik")][0].args // []')"
flag_live=0
jq -e --arg f "$FLAG" 'any(.[]; . == $f)' <<<"$live_args" >/dev/null && flag_live=1
verified="$(kubectl get namespace traefik -o json | jq -r --arg a "$VERIFIED_ANNOTATION" '.metadata.annotations[$a] // ""')"
if [ "$flag_live" -eq 1 ] && [ "$verified" = "true" ]; then
  echo "${MIG}: already applied — skipping."
  exit 0
fi

if [ "$flag_live" -eq 0 ]; then
  HELM=""
  for h in helm /usr/local/bin/helm; do
    if command -v "$h" >/dev/null 2>&1; then HELM="$h"; break; fi
  done
  [ -n "$HELM" ] || { echo "${MIG}: helm not found on PATH — skipping." >&2; exit 0; }

  HELM_HOME_DIR="$(mktemp -d)"
  trap 'rm -rf "$HELM_HOME_DIR"' EXIT
  export HOME="$HELM_HOME_DIR"
  export HELM_CACHE_HOME="$HELM_HOME_DIR/cache"
  export HELM_CONFIG_HOME="$HELM_HOME_DIR/config"
  export HELM_DATA_HOME="$HELM_HOME_DIR/data"
  mkdir -p "$HELM_CACHE_HOME" "$HELM_CONFIG_HOME" "$HELM_DATA_HOME"
  HELM_ERR="$HELM_HOME_DIR/helm.err"

  # --- where the release is now ----------------------------------------------
  # A failed READ exits non-zero (the runner retries next converge); only a
  # successful listing without the release means "nothing to do here".
  if ! releases="$(timeout 60 "$HELM" list -n traefik -a -o json 2>"$HELM_ERR")"; then
    echo "${MIG}: helm list failed — will retry on the next converge: $(cat "$HELM_ERR")" >&2
    exit 1
  fi
  rel="$(jq -c '[.[]? | select(.name == "traefik")][0] // {}' <<<"$releases")"
  deployed_ver="$(jq -r '.chart // ""' <<<"$rel" | sed -n 's/^traefik-//p')"
  status="$(jq -r '.status // ""' <<<"$rel")"
  if [ -z "$deployed_ver" ]; then
    echo "${MIG}: traefik helm release not found in ns traefik (installed out-of-band?) — skipping." >&2
    exit 0
  fi
  if [ "$status" != "deployed" ]; then
    echo "${MIG}: the traefik release is ${status} (an earlier helm run was cut short, or one is running) — not upgrading over it; the next converge retries." >&2
    exit 1
  fi

  timeout 60 "$HELM" repo add traefik https://traefik.github.io/charts >/dev/null 2>&1 || true
  timeout 60 "$HELM" repo update traefik >/dev/null 2>&1 || timeout 90 "$HELM" repo update >/dev/null 2>&1 || true

  # --- the release's own values, handed back whole ---------------------------
  # A read that does not look like this platform's release would be installed
  # as the entire configuration — refuse it instead.
  if ! values="$("$HELM" get values traefik -n traefik -o json 2>"$HELM_ERR")"; then
    echo "${MIG}: helm get values failed — will retry on the next converge: $(cat "$HELM_ERR")" >&2
    exit 1
  fi
  if ! jq -e '.deployment.kind == "DaemonSet" and (.ports.websecure.hostPort // 0) == 443 and (.metrics.prometheus | type) == "object"' <<<"$values" >/dev/null 2>&1; then
    echo "${MIG}: helm get values does not look like the bootstrap release (no DaemonSet/hostPort 443/metrics.prometheus) — refusing to re-install it as the whole configuration." >&2
    exit 1
  fi

  # Carry the reconciler-owned trustedIPs args from the LIVE DaemonSet.
  args="$(jq -c '.additionalArguments // []' <<<"$values")"
  for ep in web websecure; do
    prefix="--entryPoints.${ep}.forwardedHeaders.trustedIPs="
    lv="$(jq -r --arg p "$prefix" '[.[] | strings | select(startswith($p))] | last // ""' <<<"$live_args")"
    [ -n "$lv" ] || continue
    args="$(jq -c --arg p "$prefix" --arg a "$lv" '
      if any(.[]; type == "string" and startswith($p))
      then map(if type == "string" and startswith($p) then $a else . end)
      else . + [$a] end' <<<"$args")"
  done

  VALUES_FILE="$HELM_HOME_DIR/traefik-values.json"
  jq --argjson args "$args" '.additionalArguments = $args
    | .metrics.prometheus.addRoutersLabels = true' <<<"$values" > "$VALUES_FILE"

  # Pinned to the DEPLOYED chart: this changes one value and must never move
  # the chart (a newer node would be downgraded, an older one upgraded).
  if ! timeout 30 "$HELM" upgrade traefik traefik/traefik \
       --namespace traefik --version "$deployed_ver" -f "$VALUES_FILE" --dry-run >/dev/null 2>"$HELM_ERR"; then
    echo "${MIG}: chart ${deployed_ver} refuses the values — nothing changed; the next converge retries: $(tail -n 5 "$HELM_ERR" | tr '\n' ' ')" >&2
    exit 1
  fi

  echo "${MIG}: enabling router metrics on traefik chart ${deployed_ver} …"
  # --atomic: an upgrade that does not become ready is rolled back by helm
  # itself, rather than leaving one node without ingress.
  "$HELM" upgrade traefik traefik/traefik \
    --namespace traefik \
    --version "$deployed_ver" \
    -f "$VALUES_FILE" \
    --atomic \
    --wait \
    --timeout 240s

  live_args="$(kubectl -n traefik get daemonset traefik -o json \
    | jq -c '[.spec.template.spec.containers[] | select(.name == "traefik")][0].args // []')"
  if ! jq -e --arg f "$FLAG" 'any(.[]; . == $f)' <<<"$live_args" >/dev/null; then
    echo "${MIG}: helm upgrade succeeded but the DaemonSet does not carry ${FLAG}." >&2
    exit 1
  fi
fi

# --- prove every pod LOADED its plugins ---------------------------------------
# A pod that cannot load a plugin still reports Ready, but Traefik then drops
# every router with a plugin middleware (both panels, every WAF route). The
# Traefik version is unchanged, so a "disabled" verdict is reported, not rolled
# back (see the header).
deadline=$(( $(date +%s) + PLUGIN_VERDICT_WAIT ))
while :; do
  pending=0; failed=""
  pods="$(kubectl -n traefik get pods -l app.kubernetes.io/name=traefik -o json \
    | jq -r '.items[] | select(.metadata.deletionTimestamp == null) | .metadata.name')"
  # No pods is not "all loaded".
  [ -n "$pods" ] || pending=1
  for pod in $pods; do
    verdicts="$(kubectl -n traefik logs "$pod" -c traefik 2>/dev/null | grep -E 'Plugins (are disabled|loaded)' || true)"
    if grep -q 'Plugins are disabled' <<<"$verdicts"; then
      failed="${failed} ${pod}"
    elif ! grep -q 'Plugins loaded' <<<"$verdicts"; then pending=$((pending + 1)); fi
  done
  if [ -n "$failed" ]; then
    echo "${MIG}: Traefik reported its plugins disabled on${failed} after the roll. The Traefik version did not change, so a rollback would start the same Traefik — read those pods' logs. The next converge checks again." >&2
    exit 1
  fi
  [ "$pending" -eq 0 ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "${MIG}: ${pending} Traefik pod(s) logged no plugin verdict within ${PLUGIN_VERDICT_WAIT}s — the next converge checks them again." >&2
    exit 1
  fi
  sleep 5
done

kubectl annotate namespace traefik --overwrite "${VERIFIED_ANNOTATION}=true" >/dev/null
echo "${MIG}: applied — Traefik exports per-router metrics; every pod loaded its plugins."
