#!/usr/bin/env bash
# description: Traefik moves to chart 43.1.0 (Traefik v3.7.20 -> v3.8.0, a new minor); rolls the DaemonSet node by node.
# idempotent: the guard reads the release with `helm list` and exits 0 when it is at a chart newer than 43.1.0 (in any state: a newer chart belongs to its own migration), or `deployed` at 43.1.0 with the traefik namespace's insula.host/traefik-chart-verified annotation saying every pod loaded its plugins on it (a floor, never a ceiling); at 43.1.0 but unverified it re-runs only the plugin check. Runs on CONTROL-PLANE nodes only (helm needs the admin kubeconfig); a second server finds the first one's result and skips.
# allow-paths: none — operates solely on the cluster via helm + the node kubeconfig; helm's cache/config/data dirs and the pulled chart archive live in a private mktemp -d (PrivateTmp), removed on EXIT, because ProtectHome=yes makes $HOME/.config unwritable.
# blocks-on-failure: no    # ADR-056: --atomic and the plugin check roll a failed upgrade back to the working Traefik; the next converge retries, at most three upgrade attempts per chart; no later migration depends on this one.
# phase: before-services    # ADR-064: swaps the chart version under the release's own values; needs nothing from the new release's manifests
# interrupts: ingress    # helm upgrade of the traefik release: the DaemonSet rolls one node at a time (maxUnavailable 1, no surge), and each node's sites are reachable only through the other nodes for the seconds its Traefik restarts.
set -euo pipefail

# Backfills the Traefik chart bump onto EXISTING clusters. scripts/bootstrap.sh
# installs chart 43.1.0 on fresh clusters (TRAEFIK_CHART_VERSION);
# ci-migration-coverage.sh requires this migration to accompany that change.
#
# WHAT CHANGES: chart 42.4.3 -> 43.1.0 moves Traefik v3.7.20 -> v3.8.0, a new
# minor. Its changes are almost all Gateway API features, which the platform
# does not enable; besides those it adds a tap middleware, per-router
# responding timeouts, `**.` host wildcards, Yaegi v2 as an opt-in plugin
# runtime, and resolves `urn:k8s:configmap:` strings in plugin configuration.
# The default plugin runtime stays Yaegi v1 (still yaegi v0.16.3), and no
# plugin configuration here holds a `urn:k8s:` string. The chart's breaking
# change is that it supports only Traefik v3.7+. Rendered with bootstrap's
# values, 42.4.3 and 43.1.0 differ in the version labels, the image and one
# permission: 43.1.0 lets Traefik read pods only in its own namespace (a Role
# and RoleBinding there) instead of in every namespace (the ClusterRole rule
# goes); Traefik reads only its own pod. 43.1.0 changes only Traefik Hub's
# CRDs, which the platform does not use (and Helm never upgrades a chart's
# crds/ anyway). The image changes, so the DaemonSet rolls.
#
# The chart archive is pulled and checked against its pinned SHA-256 (the same
# digest as CHART_SHA256 in bootstrap.sh) before anything installs it: a chart
# repository can serve other bytes under a version it already published.
#
# HOW: the release's own user values, handed back whole with `-f` against the
# new chart, whose defaults then apply. NOT `--reuse-values`: that keeps the
# OLD chart's defaults. Same values handling as 2026.11.9/0001 and
# 2026.11.13/0001: the
# forwardedHeaders.trustedIPs args that platform-api's cluster-trusted-proxies
# reconciler patches onto the LIVE DaemonSet are carried, or this roll would
# cut trust back to loopback until the reconciler's next tick rolls Traefik a
# second time. The values are checked against the new chart with a dry run
# first: one it refuses fails the script without counting an attempt, since
# nothing rolled. The dead dual-stack service keys 2026.11.9/0001 drops are
# dropped here too: a cluster whose run of that migration failed still
# carries them, and the chart's schema refuses them.
# Blast radius (by design): the DaemonSet rolls (maxUnavailable=1, no surge —
# hostPorts); ingress on each node blips for the seconds its pod restarts. A
# Traefik that cannot load its plugins drops every router that uses one (both
# panels, every WAF route), so a pod reporting its plugins disabled after the
# upgrade rolls the release back, marks the chart rejected and fails the script.
#
# Every failure path must fit the runner's 10-minute budget and must not loop:
#   * the chart pull takes at most 30s and the dry run of the values 30s;
#     helm then waits at most 240s, and --atomic's own rollback at most as
#     long (the script stops there); or the plugin check waits 90s and its
#     rollback at most 190s (worst 585s with the plugin loop's last 5s
#     sleep, plus the short kubectl and helm reads between them);
#   * an upgrade attempt is counted on the namespace before it starts — after
#     three, the script stops trying (each attempt rolls ingress on every node);
#     values the dry run refuses are not an attempt: nothing rolls, and each
#     converge reports them again until they are fixed;
#   * success is recorded as insula.host/traefik-chart-verified, so a run cut
#     short after the upgrade re-checks the plugins next time instead of
#     reading "already at 43.1.0" as done;
#   * a release left pending by a killed run is reported, not upgraded over.

MIG="traefik-chart-43-1-0-bump"
TARGET_CHART="43.1.0"
TARGET_APP="v3.8.0"
# The archive's SHA-256 — keep equal to CHART_SHA256[traefik-43.1.0] in bootstrap.sh.
CHART_SHA256="301a57a778c4ad7130dfe6bd13a5ed6c546551b9a22df45cc90a3fb206acf53f"
CHART_URL="https://traefik.github.io/charts/traefik/traefik-${TARGET_CHART}.tgz"
REJECTED_ANNOTATION="insula.host/traefik-chart-rejected"
VERIFIED_ANNOTATION="insula.host/traefik-chart-verified"
ATTEMPTS_ANNOTATION="insula.host/traefik-chart-attempts"
ATTEMPT_TOKEN="${TARGET_CHART}+values"
MAX_ATTEMPTS=3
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

chart_ver_ge() { # chart_ver_ge <have> <want> -> 0 when have >= want
  local a="${1#v}" b="${2#v}"
  [ "$a" = "$b" ] && return 0
  [ "$(printf '%s\n%s\n' "$a" "$b" | sort -V | head -n1)" = "$b" ]
}
# A pending-* release whose last revision is over 15 minutes old is a run that
# was killed (the host-config unit bounds a whole converge to 600s), not one in
# progress. For this stateless controller chart, rolling back to the last
# deployed revision is safe; the upgrade then runs again.
recover_stale_pending() { # recover_stale_pending <release> <namespace>
  local hist updated age rev
  command -v jq >/dev/null 2>&1 || return 1
  hist="$(timeout 60 "$HELM" history "$1" -n "$2" -o json 2>/dev/null)" || return 1
  updated="$(jq -r '.[-1].updated // ""' <<<"$hist")"
  [ -n "$updated" ] || return 1
  age=$(( $(date +%s) - $(date -d "$updated" +%s 2>/dev/null || date +%s) ))
  [ "$age" -gt 900 ] || return 1
  rev="$(jq -r '[.[] | select(.status == "deployed" or .status == "superseded")] | last | .revision // empty' <<<"$hist")"
  [ -n "$rev" ] || return 1
  echo "${MIG}: release $1 has been ${status} for ${age}s — a killed run; rolling it back to revision ${rev}." >&2
  timeout 300 "$HELM" rollback "$1" "$rev" -n "$2" --wait --timeout 240s >&2
}
ns_annotation() { # ns_annotation <key> -> the traefik namespace's value, or ""
  kubectl get namespace traefik -o json | jq -r --arg a "$1" '.metadata.annotations[$a] // ""'
}

# --- where the release is now -------------------------------------------------
# A failed READ exits non-zero (the runner retries next converge); only a
# successful listing without the release means "nothing to do here".
HELM_ERR="$HELM_HOME_DIR/helm.err"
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
case "$status" in
  pending-*)
    if recover_stale_pending traefik traefik \
       && releases="$(timeout 60 "$HELM" list -n traefik -a -o json 2>"$HELM_ERR")"; then
      rel="$(jq -c '[.[]? | select(.name == "traefik")][0] // {}' <<<"$releases")"
      deployed_ver="$(jq -r '.chart // ""' <<<"$rel" | sed -n 's/^traefik-//p')"
      status="$(jq -r '.status // ""' <<<"$rel")"
    else
      echo "${MIG}: the traefik release is ${status} (an earlier helm run was cut short, or one is running) — not upgrading over it. If it stays so, check 'helm history traefik -n traefik' and roll back to the last deployed revision; the next converge retries." >&2
      exit 1
    fi ;;
esac

# A newer chart, whatever its status, belongs to the migration that brought it:
# never downgrade it to this one.
if [ "${deployed_ver#v}" != "${TARGET_CHART#v}" ] && chart_ver_ge "$deployed_ver" "$TARGET_CHART"; then
  echo "${MIG}: traefik already at chart ${deployed_ver} (newer than ${TARGET_CHART}, ${status}) — nothing to do."
  exit 0
fi
need_upgrade=1
if [ "$status" = "deployed" ] && [ "${deployed_ver#v}" = "${TARGET_CHART#v}" ]; then
  if [ "$(ns_annotation "$VERIFIED_ANNOTATION")" = "$TARGET_CHART" ]; then
    echo "${MIG}: traefik already at chart ${deployed_ver} (>= ${TARGET_CHART}) — nothing to do."
    exit 0
  fi
  echo "${MIG}: traefik is at chart ${TARGET_CHART} but its plugins were never confirmed loaded — checking them."
  need_upgrade=0
fi

# The revision to roll back to if the new Traefik cannot load its plugins: the
# newest DEPLOYED-then-superseded revision on another chart version, and the
# Traefik version it ran.
history_json="$("$HELM" history traefik -n traefik -o json 2>/dev/null || true)"
prev_rev="$(jq -r --arg c "traefik-${TARGET_CHART}" \
      '[.[] | select(.chart != $c and (.status == "deployed" or .status == "superseded"))] | last | .revision // empty' \
      <<<"$history_json" 2>/dev/null || true)"
prev_app="$(jq -r --arg r "$prev_rev" '[.[] | select((.revision | tostring) == $r)] | last | .app_version // empty' \
      <<<"$history_json" 2>/dev/null || true)"

if [ "$need_upgrade" -eq 1 ]; then
  # A chart whose Traefik already refused its plugins (see the end) is not
  # retried: every attempt would roll ingress on every node, each converge.
  if [ "$(ns_annotation "$REJECTED_ANNOTATION")" = "$TARGET_CHART" ]; then
    echo "${MIG}: Traefik chart ${TARGET_CHART} refused its plugins on an earlier attempt — not retrying (to retry: kubectl annotate namespace traefik ${REJECTED_ANNOTATION}-)." >&2
    exit 1
  fi
  attempts="$(ns_annotation "$ATTEMPTS_ANNOTATION")"
  n=0
  case "$attempts" in "${ATTEMPT_TOKEN}:"*) n="${attempts##*:}" ;; esac
  case "$n" in ''|*[!0-9]*) n=0 ;; esac
  if [ "$n" -ge "$MAX_ATTEMPTS" ]; then
    echo "${MIG}: ${n} upgrade attempts to chart ${TARGET_CHART} failed — not retrying (to retry: kubectl annotate namespace traefik ${ATTEMPTS_ANNOTATION}-)." >&2
    exit 1
  fi

  # --- the chart, checked before anything installs it -------------------------
  # Pulled by its URL in the repository index, so no repository is added or
  # updated (that alone could take 150s of the budget). A failed pull or a
  # digest mismatch changes nothing and is not an attempt; the next converge
  # tries again.
  CHART="$HELM_HOME_DIR/traefik-${TARGET_CHART}.tgz"
  if ! timeout 30 "$HELM" pull "${CHART_URL}" -d "$HELM_HOME_DIR" >/dev/null 2>"$HELM_ERR" \
     || [ ! -f "$CHART" ]; then
    echo "${MIG}: could not pull traefik chart ${TARGET_CHART} — nothing changed; the next converge retries: $(tail -n 3 "$HELM_ERR" | tr '\n' ' ')" >&2
    exit 1
  fi
  if ! echo "${CHART_SHA256}  ${CHART}" | sha256sum -c - >/dev/null 2>&1; then
    echo "${MIG}: traefik chart ${TARGET_CHART} does not match its pinned SHA-256 — not upgrading." >&2
    exit 1
  fi

  # --- the release's own values, handed back whole ----------------------------
  # A read that does not look like this platform's release would be installed
  # as the entire configuration — refuse it instead.
  if ! values="$("$HELM" get values traefik -n traefik -o json 2>"$HELM_ERR")"; then
    echo "${MIG}: helm get values failed — will retry on the next converge: $(cat "$HELM_ERR")" >&2
    exit 1
  fi
  if ! jq -e '.deployment.kind == "DaemonSet" and (.ports.websecure.hostPort // 0) == 443' <<<"$values" >/dev/null 2>&1; then
    echo "${MIG}: helm get values does not look like the bootstrap release (no DaemonSet/hostPort 443) — refusing to re-install it as the whole configuration." >&2
    exit 1
  fi

  # Carry the reconciler-owned trustedIPs args from the LIVE DaemonSet.
  live_args="$(kubectl -n traefik get daemonset traefik -o json \
    | jq -c '[.spec.template.spec.containers[] | select(.name == "traefik")][0].args // []')"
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

  # The dead dual-stack keys (see HOW) go; the chart's schema refuses them.
  dead="$(jq -r '[(if (.service | type) == "object" then .service else {} end) | keys[] | select(. == "ipFamilyPolicy" or . == "ipFamilies")] | join(", ")' <<<"$values")"
  if [ -n "$dead" ]; then
    echo "${MIG}: dropping service ${dead} from the release's values — no chart renders them (the Service keeps its families); chart ${TARGET_CHART} refuses them."
  fi

  VALUES_FILE="$HELM_HOME_DIR/traefik-values.json"
  jq --argjson args "$args" '.additionalArguments = $args
    | if (.service | type) == "object" then .service |= del(.ipFamilyPolicy, .ipFamilies) else . end' <<<"$values" > "$VALUES_FILE"

  # Values the new chart refuses fail here, before anything rolls, and do not
  # count as an attempt.
  if ! timeout 30 "$HELM" upgrade traefik "$CHART" \
       --namespace traefik -f "$VALUES_FILE" --dry-run >/dev/null 2>"$HELM_ERR"; then
    echo "${MIG}: chart ${TARGET_CHART} refuses the release's values — nothing changed; the next converge retries: $(tail -n 5 "$HELM_ERR" | tr '\n' ' ')" >&2
    exit 1
  fi

  kubectl annotate namespace traefik --overwrite "${ATTEMPTS_ANNOTATION}=${ATTEMPT_TOKEN}:$((n + 1))" >/dev/null
  echo "${MIG}: upgrading traefik chart ${deployed_ver} -> ${TARGET_CHART} (Traefik ${TARGET_APP}), attempt $((n + 1)) of ${MAX_ATTEMPTS} …"
  # --atomic: an upgrade that does not become ready is rolled back by helm
  # itself. Without it a timeout leaves the release `failed` and, with
  # maxUnavailable=1 and no surge (hostPorts), one node without ingress until a
  # later converge.
  "$HELM" upgrade traefik "$CHART" \
    --namespace traefik \
    -f "$VALUES_FILE" \
    --atomic \
    --wait \
    --timeout 240s

  image="$(kubectl -n traefik get daemonset traefik -o json \
    | jq -r '[.spec.template.spec.containers[] | select(.name == "traefik")][0].image')"
  case "$image" in
    *":${TARGET_APP}"|*":${TARGET_APP#v}") ;;
    *) echo "${MIG}: helm upgrade succeeded but the DaemonSet runs ${image}, not ${TARGET_APP}." >&2; exit 1 ;;
  esac
fi

# --- prove every pod LOADED its plugins ---------------------------------------
# A pod that cannot load a plugin still reports Ready, but Traefik then drops
# every router with a plugin middleware. Each pod logs one verdict at startup;
# the whole log is read, since the startup line is the first one. After a
# version change any "disabled" verdict is treated as caused by it, and the
# release is rolled back. When the revision before ran the same Traefik, a
# "disabled" verdict cannot come from the chart: rolling back would restart
# the same Traefik, so it is reported and checked again next converge instead,
# and the chart is not marked rejected.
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
  if [ -n "$failed" ] && [ "${prev_app#v}" = "${TARGET_APP#v}" ]; then
    echo "${MIG}: Traefik ${TARGET_APP} reported its plugins disabled on${failed}. The revision before ran the same Traefik (${prev_app}), so this chart is not the cause and a rollback would not help — not rolling back; read those pods' logs. The next converge checks again." >&2
    exit 1
  fi
  if [ -n "$failed" ]; then
    echo "${MIG}: Traefik ${TARGET_APP} reported its plugins disabled on${failed} — rolling the release back to revision ${prev_rev:-previous} and marking chart ${TARGET_CHART} rejected." >&2
    timeout 190 "$HELM" rollback traefik ${prev_rev:+"$prev_rev"} -n traefik --wait --timeout 180s >&2 || true
    kubectl annotate namespace traefik --overwrite "${REJECTED_ANNOTATION}=${TARGET_CHART}" >&2 || true
    exit 1
  fi
  [ "$pending" -eq 0 ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "${MIG}: ${pending} Traefik pod(s) logged no plugin verdict within ${PLUGIN_VERDICT_WAIT}s — the next converge checks them again (chart ${TARGET_CHART} is not marked verified)." >&2
    exit 1
  fi
  sleep 5
done

kubectl annotate namespace traefik --overwrite "${VERIFIED_ANNOTATION}=${TARGET_CHART}" >/dev/null
kubectl annotate namespace traefik "${ATTEMPTS_ANNOTATION}-" >/dev/null 2>&1 || true
echo "${MIG}: applied — traefik at chart ${TARGET_CHART} (${TARGET_APP}); every pod loaded its plugins."
