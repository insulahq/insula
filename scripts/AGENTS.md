# scripts/ — bootstrap, CI guards, integration harness

Applies to `scripts/` (and the host migrations under `platform/host-migrations/`).

- Every script that writes to `/tmp` must `trap … EXIT` clean up — tmpfs leftovers pin node RAM.
- Docker-based tests copy files in (`docker cp`, a build context) and publish ports through
  `scripts/lib/docker-ports.sh`: the daemon can be remote, refuse bind mounts and pass on only a
  few ports.
- `scripts/ci-local.sh --quiet` runs the CI checks of your diff locally (see root `AGENTS.md`);
  each guard is `scripts/ci-*.sh`, the integration harness is `scripts/integration-*.sh`.
- Always provision via **`./scripts/bootstrap.sh`** — never raw `curl get.k3s.io`.

## bootstrap.sh pins reach fresh installs only
A `bootstrap.sh` infra-version-pin bump (`K3S_VERSION`, `CALICO_VERSION`, `LONGHORN_VERSION`,
`TRAEFIK_CHART_VERSION`, `CNPG_CHART_VERSION`, `snap_ver`, …) reaches FRESH installs ONLY.
Existing clusters are upgraded **in place by a per-release host-migration**
(`platform/host-migrations/<ver>/NNNN-*.sh`, ADR-045 W10c) — embedded in the signed
`platform-ops` binary, run host-side by the `platform-ops host-config` converger in `enforce`
mode; **NOT by Flux/RC** (Flux only applies app overlays).
- Author one with `scripts/new-host-migration.sh <name>` (idempotent, `# idempotent:` /
  `# allow-paths:` headers).
- CI guard `ci-migration-coverage.sh` **fails any pin, firewall-shape, bootstrap systemd-unit or
  bootstrap helm-values change with no matching host-migration** (refresh
  `scripts/.firewall-shape.sha256` via `--update-baseline`). A helm **values file** is only
  covered when its heredoc delimiter ends in `VALUES` — rename the heredoc, never loosen the guard.
- k3s is the exception (`platform-ops cluster upgrade`, SUC Plans).

## Supported OSes
Tier-1: Debian 12/13, Ubuntu 22.04/24.04 LTS. Tier-2: RHEL/Rocky/Alma 9, CentOS Stream 9/10,
Amazon Linux 2023. `bootstrap.sh` dispatches apt vs dnf via `OS_FAMILY`; fails fast on
EOL/unsupported. Matrix harness: `scripts/test-bootstrap-os-matrix.sh`.
