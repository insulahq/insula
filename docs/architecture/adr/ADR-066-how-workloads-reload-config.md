# ADR-066 — How workloads pick up changed config

**Status:** Accepted (2026-12-27).
**Roadmap:** R34.

## Context

Most programs read their configuration once, at start. When a ConfigMap changes, the pods keep the
old values until something restarts them, and nothing says so. A changed Dex configuration once
went unnoticed for nine days that way.

The platform restarted workloads in three ways, chosen case by case: a content hash in the
ConfigMap's name, an annotation for Stakater Reloader, and hash stamps written by four backend
reconcilers. An audit of every ConfigMap read by a Deployment, StatefulSet or DaemonSet in the
three overlays found five that nothing covered: `roundcube-config-extra`, `platform-config`,
`platform-mail-acme`, `default-controller-env` and `vmsingle-recycler`.

Two facts shape the choice:

- **Reloader reacts to events.** A change made while it is down is not caught up.
  `--sync-after-restart` is no remedy: it restarts every annotated workload at each start of
  Reloader. A content hash has no such window, because config and pod template arrive together.
- **Some stamps are more than a trigger.** A hash on the pod says which config that pod runs. The
  platform reads three of the four back: the WAF is switched on for a mail host only once the WAF
  pods run its exclusions, assigning a backup target waits until the shim serves it, and the
  Trusted Proxies page counts the panel pods that are up to date. Reloader's annotation cannot
  answer that.

## Decision

Take the first rule that fits.

1. **Content hash — whoever writes the config also writes the workload.** In git: a
   `configMapGenerator` with the name suffix on. In platform-api, when it renders the whole
   workload: a hash of the config in the pod template (`ingress-auth`, `oidc/panel-proxy`,
   `backup-source-shim`).
2. **Reloader — config and workload have different writers, or something looks the ConfigMap up by
   its literal name.** Name it in `configmap.reloader.stakater.com/reload` on the workload; name
   it explicitly rather than using `auto`. Vendored manifests that keep their upstream shape use
   this too.
3. **A stamp by platform-api — only where platform-api reads the stamp back as proof** of what the
   pods run: `waf-rule-exclusions`, `backup-rclone-shim`, `cluster-trusted-proxies`.
4. **No restart — the program reads the file again while it runs.**

Rules 3 and 4 are exceptions. Each is listed with its reason in
`scripts/ci-config-reload-check.py`.

## Consequences

- `scripts/ci-config-reload-check.py` renders the overlays and fails on a ConfigMap that no rule
  covers, on an annotation naming one the pods do not read, and on an exception nothing needs. It
  does not see workloads platform-api creates at runtime, nor Secrets.
- platform-api alerts when Reloader has been down for 15 minutes, and again when it is back, with
  the advice to check what was changed in between (`config-reload-health`). A shorter gap is not
  reported.
- The webmail feature CSS moved from a stamp to Reloader; nothing read that stamp. It loses the
  repair every five minutes of a missed restart, which is acceptable for hiding a menu entry.
- A change to `platform-config` or `platform-mail-acme` now restarts platform-api, and one to
  `platform-config` the admin panel. In a release it coincides with the new image, so the pods are
  replaced twice within moments. Running `bootstrap.sh` again writes its own values first and Flux
  then restores those from git: that restarts them too, and they end on the values from git.
- Reloader acts on edits only. Creating or deleting an optional ConfigMap such as
  `platform-mail-acme` on a running cluster restarts nothing.
- Kustomize computes the hash before Flux fills in `${DOMAIN}` and the other cluster variables. A
  changed variable alone does not change the name.
- `crowdsec-agent-simulation` uses Reloader, and platform-api also deletes the agent pods after a
  write: it decides whether real users are banned, so it does not depend on one component.

## Alternatives considered

- **Reloader for everything.** One mechanism, but it gives up the hash's guarantee for the
  WAF, ingress and CrowdSec configuration, and the proof the three stamps provide.
- **Hashes for everything.** Impossible for config written at runtime, and for `platform-config`,
  which scripts look up by name.
