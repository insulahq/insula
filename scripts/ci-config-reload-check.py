#!/usr/bin/env python3
"""CI guard: every workload that reads a ConfigMap picks up a change to it (ADR-066).

Renders the cluster overlays and checks each ConfigMap a Deployment, StatefulSet or
DaemonSet reads (volumes, projected volumes, env, envFrom). One of these must hold:

  hash      Kustomize puts a content hash in the ConfigMap's name
  Reloader  the workload names it in configmap.reloader.stakater.com/reload
            (or carries an auto annotation)
  EXEMPT    listed below, with the reason

An annotation naming a ConfigMap the workload does not read, and an EXEMPT entry
nothing needs any more, fail too: both look like cover and are none.

Usage: ci-config-reload-check.py [rendered.yaml ...]   (default: renders the overlays)
"""
import os
import re
import subprocess
import sys

import yaml

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
OVERLAYS = ("development", "staging", "production")
KINDS = ("Deployment", "StatefulSet", "DaemonSet")
NAMED = "configmap.reloader.stakater.com/reload"
SEARCH = "reloader.stakater.com/search"
EXCLUDE = "configmaps.exclude.reloader.stakater.com/reload"
IGNORE = "reloader.stakater.com/ignore"
AUTO = ("reloader.stakater.com/auto", "configmap.reloader.stakater.com/auto")
HASHED = re.compile(r"-[bcdfghkmt2456789]{10}$")

STAMPED = "platform-api stamps its hash on the pods and reads it back as proof: "
LIVE = "read again while running: "
EXEMPT = {
    ("platform/admin-panel", "cluster-trusted-proxies"): STAMPED + "the count of updated panel pods",
    ("platform/tenant-panel", "cluster-trusted-proxies"): STAMPED + "the count of updated panel pods",
    ("traefik/modsec-crs", "modsec-crs-exclusions"): STAMPED + "the WAF on mail hosts waits for it",
    ("traefik/modsec-crs", "modsec-crs-exclusions-dynamic"): STAMPED + "the WAF on mail hosts waits for it",
    ("platform/backup-rclone-shim", "backup-rclone-shim-config"): STAMPED + "assigning a backup target waits for it",
    ("platform/platform-api", "platform-version"): "changes only together with the image",
    ("mail/mail-stack-standby-replicate", "mail-standby-settings"): LIVE + "at every sync",
    ("monitoring/vmsingle", "vmsingle-scrape-config"): LIVE + "-promscrape.configCheckInterval",
    ("monitoring/vmsingle", "vmsingle-streamaggr-config"): LIVE + "the recycler sidecar sends SIGHUP",
    ("monitoring/vmsingle", "vmsingle-read-driven"): LIVE + "the recycler sidecar sends SIGHUP",
}


def config_maps(pod):
    """Names of the ConfigMaps a pod spec reads."""
    names = set()
    for c in (pod.get("initContainers") or []) + (pod.get("containers") or []):
        for e in c.get("env") or []:
            ref = (e.get("valueFrom") or {}).get("configMapKeyRef")
            if ref:
                names.add(ref["name"])
        for e in c.get("envFrom") or []:
            if e.get("configMapRef"):
                names.add(e["configMapRef"]["name"])
    for v in pod.get("volumes") or []:
        sources = [v] + ((v.get("projected") or {}).get("sources") or [])
        names.update(s["configMap"]["name"] for s in sources if s.get("configMap"))
    return names


def check(docs):
    """(problems, the EXEMPT keys that were needed) for one rendered overlay."""
    problems, used = [], set()
    rendered = {(d["metadata"].get("namespace"), d["metadata"]["name"])
                for d in docs if d["kind"] == "ConfigMap"}
    ignored = {(d["metadata"].get("namespace"), d["metadata"]["name"])
               for d in docs if d["kind"] == "ConfigMap"
               and str((d["metadata"].get("annotations") or {}).get(IGNORE)).lower() == "true"}
    for d in docs:
        if d["kind"] not in KINDS:
            continue
        meta, template = d["metadata"], d["spec"]["template"]
        ns, workload = meta.get("namespace"), f"{meta.get('namespace')}/{meta['name']}"
        # Reloader reads the pod template's annotations only when the workload has none of these.
        own = meta.get("annotations") or {}
        if not any(k in own for k in (NAMED, SEARCH, *AUTO)):
            own = (template.get("metadata") or {}).get("annotations") or {}
        auto = any(str(own.get(k, "")).lower() == "true" for k in AUTO)
        excluded = {n.strip() for n in str(own.get(EXCLUDE, "")).split(",")}
        named = {n.strip() for n in str(own.get(NAMED, "")).split(",") if n.strip()}
        reads = config_maps(template["spec"])
        for name in sorted(named - reads):
            problems.append(f"{workload}: the Reloader annotation names {name}, which the pods do not read")
        for name in sorted(reads):
            reloaded = (auto or name in named) and name not in excluded and (ns, name) not in ignored
            if reloaded or (HASHED.search(name) and (ns, name) in rendered):
                continue
            if (workload, name) in EXEMPT:
                used.add((workload, name))
                continue
            problems.append(f"{workload}: a change to ConfigMap {name} does not restart it")
    return problems, used


def render(overlay):
    path = os.path.join(ROOT, "k8s", "overlays", overlay)
    return subprocess.run(["kubectl", "kustomize", path], check=True, stdout=subprocess.PIPE, text=True).stdout


def main(files):
    sources = [(f, open(f, encoding="utf-8").read()) for f in files] or [(o, render(o)) for o in OVERLAYS]
    failed, used = False, set()
    for label, text in sources:
        problems, needed = check([d for d in yaml.safe_load_all(text) if d])
        used |= needed
        for p in problems:
            failed = True
            print(f"ERROR [{label}] {p}", file=sys.stderr)
    if not files:
        for workload, name in sorted(set(EXEMPT) - used):
            failed = True
            print(f"ERROR EXEMPT lists {workload} / {name}, but no overlay needs it: remove it", file=sys.stderr)
    if failed:
        print("How a workload has to pick up changed config: docs/architecture/adr/"
              "ADR-066-how-workloads-reload-config.md", file=sys.stderr)
        return 1
    print(f"OK: every ConfigMap a workload reads restarts it on change ({len(sources)} render(s))")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
