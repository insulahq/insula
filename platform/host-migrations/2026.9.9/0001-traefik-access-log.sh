#!/usr/bin/env bash
# idempotent: reads the live Traefik DaemonSet's current accessLog config with
#             -o jsonpath (never by grepping `-o json` text — kubectl
#             pretty-prints, see 2026.8.18/0001) and patches only when access
#             logging is absent. A node whose Traefik already has it writes
#             nothing and re-runs are free.
# allow-paths: (none — cluster-only change via kube-API, touches no host file)
# blocks-on-failure: no    # ADR-056: the CrowdSec agent DaemonSet simply finds
#                          # no access log to parse and reports healthy while
#                          # detecting nothing. Degraded detection, not an
#                          # outage; the migration re-runs on the next pass.
# interrupts: ingress    # changes the Traefik DaemonSet's pod template, which rolls it node by node: while a node's Traefik restarts, sites are unreachable through that node for a few seconds.
set -euo pipefail

# 2026.9.9 — turn on Traefik's JSON access log on already-installed clusters.
#
# bootstrap.sh now writes `accessLog:` into the Traefik helm values, but that
# reaches FRESH INSTALLS ONLY — an existing cluster keeps the values it was
# installed with. Without this migration the CrowdSec agent added in the same
# release parses an empty log source forever: the DaemonSet runs, reports
# Ready, and http-probing / http-crawl-non-statics can never fire. Precisely
# the failure mode the agent was added to close, reproduced one layer down.
#
# It is also the platform's only per-request record. On 2026-09-05 a route was
# failing 100% of its requests and there was no way to determine who was
# calling it, because no source IP, path or user-agent is recorded anywhere.
#
# NOTE ON SCOPE: this patches the DaemonSet directly rather than re-running
# helm. Helm is not guaranteed present on a node at migration time, and a
# `helm upgrade` would re-reconcile the whole chart — far more blast radius
# than one field. The next bootstrap/helm run converges to the same value
# because bootstrap.sh now carries it in the values file.

KUBECTL="${KUBECTL:-kubectl}"
NS="traefik"
DS="traefik"

command -v "$KUBECTL" >/dev/null 2>&1 || { echo "traefik-access-log: kubectl not found — skipping"; exit 0; }

if ! "$KUBECTL" get daemonset "$DS" -n "$NS" >/dev/null 2>&1; then
  echo "traefik-access-log: DaemonSet ${NS}/${DS} not found — nothing to do"
  exit 0
fi

# Traefik reads its static config from CLI args on the DaemonSet. Access
# logging is on when --accesslog is present among them.
args="$("$KUBECTL" get daemonset "$DS" -n "$NS" \
  -o jsonpath='{.spec.template.spec.containers[0].args}' 2>/dev/null || echo '')"

# Test for the FILEPATH flag, not a bare `--accesslog`. `--accesslog=true` on
# its own logs to stdout, which the agent cannot read (the kubelet wraps stdout
# in the CRI envelope and the parser needs bare JSON). A cluster in that state
# is exactly the one this migration must still fix, so it must not be mistaken
# for a finished one.
case "$args" in
  *--accesslog.filepath*)
    echo "traefik-access-log: already enabled — no change"
    exit 0
    ;;
esac

# The volume without the args is the signature of a later `helm upgrade
# --reuse-values` having re-rendered the container args (this script patched
# them outside the release): the volume survives because volumes merge by name.
# Patching again would fail on "Duplicate value: traefik-access-log" — forever,
# on every node replaying this script — so leave it to 2026.10.3/0002, which
# moves the whole access-log configuration into the release values.
vols="$("$KUBECTL" get daemonset "$DS" -n "$NS" \
  -o jsonpath='{.spec.template.spec.volumes[*].name}' 2>/dev/null || echo '')"
case " $vols " in
  *" traefik-access-log "*)
    echo "traefik-access-log: volume present but args gone (dropped by a helm upgrade) — deferring to 2026.10.3/0002, which enables it through the release values"
    exit 0
    ;;
esac

echo "traefik-access-log: enabling JSON access log on ${NS}/${DS}"

# Append the access-log flags. A JSON-patch `add` at index '-' appends without
# rewriting the existing args, so unrelated flags (plugin config, entrypoints,
# provider settings) are preserved exactly.
#
# Headers: User-Agent is REQUIRED — the crowdsecurity/whitelists collection
# verifies search-engine crawlers by user-agent + reverse DNS, and without it
# http-crawl-non-statics would ban Googlebot from every tenant site once it is
# promoted out of simulation. Referer aids triage. Everything else is dropped:
# this log is read by a DaemonSet and lands in node-local files, so it must
# never carry Cookie or Authorization.
#
# The log must go to a FILE on a hostPath, not stdout: the agent is a separate
# DaemonSet and reads it through the node filesystem. Enabling `--accesslog`
# alone would send it to the container's stdout, where the kubelet wraps every
# line in the CRI envelope and the crowdsecurity/traefik parser — which expects
# bare JSON — could not read it.
#
# Making the directory WRITABLE is 0004's job, and it is not optional: without
# it Traefik only warns and serves on with no log at all. The two run in order
# in the same converger pass.
"$KUBECTL" patch daemonset "$DS" -n "$NS" --type=json -p '[
  {"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--accesslog=true"},
  {"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--accesslog.filepath=/var/log/traefik/access.log"},
  {"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--accesslog.format=json"},
  {"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--accesslog.fields.headers.defaultmode=drop"},
  {"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--accesslog.fields.headers.names.User-Agent=keep"},
  {"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--accesslog.fields.headers.names.Referer=keep"},
  {"op":"add","path":"/spec/template/spec/volumes/-","value":{"name":"traefik-access-log","hostPath":{"path":"/var/log/traefik","type":"DirectoryOrCreate"}}},
  {"op":"add","path":"/spec/template/spec/containers/0/volumeMounts/-","value":{"name":"traefik-access-log","mountPath":"/var/log/traefik"}}
]' >/dev/null

echo "traefik-access-log: enabled — Traefik pods will roll to pick it up"
