# Host-migrations (ADR-045 W10c)

Per-release **one-shot imperative bash scripts** run as **root** on every node by
`platform-ops host-config`. Use these for host-level changes that are not
expressible as a declarative sysctl (W10) or package (W10b) — e.g. rewriting a
config file, relabelling a mount, a one-time data move.

## How they ship & run

- Scripts live here at `platform/host-migrations/<version>/<NNNN-name>.sh`.
- The build **embeds** them into the `platform-ops` binary as SEA assets, so they
  travel with every binary — a node that self-upgrades automatically receives the
  new release's scripts (no separate sync).
- On each `host-config apply` — hourly from `platform-ops-host-config.timer`, and
  right after a self-upgrade (which itself runs on the daily
  `platform-ops-update.timer`, so a release's scripts reach a node 0–25 h after its
  containers; ADR-064 plans to move this into the upgrade) — the runner walks all shipped scripts in
  `(version, name)` order, **skips** any already applied (per-node marker at
  `/var/lib/platform/host-migrations/<version>/<name>.done`), and runs the rest.
- A **fresh** node does not replay history: bootstrap stamps every script ≤ the
  release it installs as `<name>.baseline` (`insula host-config baseline`,
  ADR-056 §5), so only newer scripts run there. This relies on your migration's
  end state ALSO being produced by `bootstrap.sh` on a fresh install — keep the
  two in sync.
- **Enforced by default**: scripts run when the `host-migrations-desired`
  ConfigMap has `mode: enforce`, which is the **default** (platform-migration
  0008; these scripts are platform-authored, CI-validated and embedded in the
  cosign-signed `platform-ops` binary, so auto-applying them is safe). An
  operator who wants report-only sets `mode: observe`. `host-config status`
  always dry-runs regardless of mode.
- **Halt on first failure** — later scripts become `blocked`; the run is
  operator-resumable (fix + re-run continues where it stopped).
- **Skip-multiple**: a node N releases behind walks the whole backlog in order.

## Scaffolding a new migration

```bash
make new-host-migration NAME=relabel-longhorn-mount   # [VERSION=2026.7.1]
```

`scripts/new-host-migration.sh` creates a contract-complete stub at
`platform/host-migrations/<next-release-version>/<NNNN>-<name>.sh` (next
version from `cut-release.sh --print-version`, next `NNNN` auto-picked). The
stub already has the shebang, `set -euo pipefail`, and both header contracts,
and **fails loudly until implemented** (an un-edited stub must never silently
no-op). It refuses to overwrite an existing migration (order-stable).

## Authoring contract (enforced by `scripts/ci-host-migrations-check.sh`)

Every script MUST:

1. Live under a CalVer version dir (e.g. `2026.6.3/`) and be named
   `NNNN-kebab-name.sh` (zero-padded numeric prefix orders within a version).
2. Start with `#!/usr/bin/env bash` and `set -euo pipefail`.
3. Be **idempotent** — re-running on a node where it already applied is a no-op
   (the runner's marker guards this, but be defensive: guard your own writes).
4. Be **self-contained relative to ordering** — it may assume earlier-numbered
   scripts have run, but NEVER that "we were on version X when this runs".
5. Be **order-stable** — once shipped, a script's path is its contract: never
   rename, renumber, or edit its body.
6. Carry the header comments documenting the contract:
   - `# idempotent: <how re-running is safe>`
   - `# allow-paths: <the host paths this script may touch>`  ← a review-time
     allow-list; any host path outside it requires a `### BREAKING` CHANGELOG note.
   - `# phase: before-services | after-services` (required from 2026.10.7, ADR-064):
     whether it runs while the previous release's services still run, or only once
     the new ones do.
   - `# description: <one line, 10–200 characters>` (required from 2026.10.7,
     ADR-064 §6): what changes on the host, in words an operator reads in the
     upgrade review. The release manifest carries it.
   Headers may be added to a shipped script; its body never changes.

Scripts run via `bash` from **stdin** (no temp file), so do not rely on `$0` or
`$BASH_SOURCE`. They get a clean minimal environment (`PATH`, `HOME` only) and a
10-minute timeout.

### Example

```bash
#!/usr/bin/env bash
# idempotent: only writes the drop-in if its content differs
# allow-paths: /etc/systemd/journald.conf.d/
set -euo pipefail
dir=/etc/systemd/journald.conf.d
want='[Journal]\nSystemMaxUse=500M\n'
mkdir -p "$dir"
printf '%b' "$want" > "$dir/.platform-cap.new"
if ! cmp -s "$dir/.platform-cap.new" "$dir/00-platform-cap.conf" 2>/dev/null; then
  mv "$dir/.platform-cap.new" "$dir/00-platform-cap.conf"
  systemctl restart systemd-journald
else
  rm -f "$dir/.platform-cap.new"
fi
```

## Installing a Helm chart

A migration that runs `helm upgrade`/`install` installs a **verified archive**,
never a `<repo>/<chart>` reference: a chart repository can serve other bytes
under a version it already published. Pull the pinned version into the
migration's private helm home, check it against the SHA-256 that bootstrap.sh's
`CHART_SHA256` pins for the same version (bump both together), and install the
file. `scripts/ci-chart-digest-check.sh` fails a migration from a release after
2026.12.6 that does otherwise.

```bash
TARGET_CHART="43.2.0"
CHART_SHA256="<sha256 of traefik-43.2.0.tgz>"   # == CHART_SHA256[traefik-43.2.0] in bootstrap.sh
timeout 120 "$HELM" pull traefik/traefik --version "$TARGET_CHART" -d "$HELM_HOME_DIR" >/dev/null
CHART="$HELM_HOME_DIR/traefik-${TARGET_CHART}.tgz"
if ! echo "${CHART_SHA256}  ${CHART}" | sha256sum -c - >/dev/null 2>&1; then
  echo "${MIG}: traefik chart ${TARGET_CHART} does not match its pinned SHA-256 — not upgrading." >&2
  exit 1
fi
timeout 600 "$HELM" upgrade traefik "$CHART" --namespace traefik -f "$VALUES_FILE" --atomic --wait
```

## Forcing function — when a migration is REQUIRED

`scripts/ci-migration-coverage.sh` (CI) fingerprints everything `bootstrap.sh`
renders ONCE at install time and compares it to the committed baseline
`scripts/.firewall-shape.sha256` (the filename predates the wider scope):

- the **host-firewall shape** (nft set declarations + input-chain drop/accept rules),
- the **infra version pins** (k3s, Calico, Longhorn, Traefik, CNPG, Flux, …),
- the **systemd units/timers** emitted by `scripts/lib/bootstrap-phases.sh`.

Units were added 2026-08-20 after the v2026.8.7 converge-on-self-upgrade trigger
nearly shipped fresh-install-only: bootstrap writes each unit once, so editing
one has the same reach as a pin bump, but the guard was not looking at unit
content. Note the guard does **not** cover `/etc/sysctl.d`, `limits.d` or
`modules-load.d` — `platform-ops host-config` reconverges those hourly, so they
are not a fresh-vs-existing gap.

**A PR that changes any of those MUST** either:

1. add a host-migration here that idempotently backfills the change onto
   existing nodes, **and** refresh the baseline
   (`./scripts/ci-migration-coverage.sh --update-baseline`, commit the hash); or
2. carry a `[no-host-migration]` waiver — the token at the **start of a
   commit-message line** (optionally indented), followed by a reason — only when
   existing nodes genuinely don't need the change — **and** refresh the baseline.
   (A mid-sentence prose mention of the token, like this sentence, does not
   count: the guard line-anchors the match.)

Otherwise the build fails. The guard compares the shape with the one the change
started from (a push: the branch tip it replaced; a pull request: its base), so a
refreshed baseline alone no longer passes a changed shape. This is why the firewall-blacklist gap (2026-06-06 —
an nft rule that only fresh installs got) cannot recur silently.

**Defence-in-depth at release time:** `scripts/cut-release.sh` re-runs the same
shape comparison across the whole delta since the previous tag and prints a
**host-migration audit** in the release plan (the migrations + `[no-host-migration]`
waivers the release will contain). If the shape changed since the last tag with
neither a migration nor a waiver, the cut is **blocked** (override:
`--allow-uncovered-host-changes`).

**Relationship to Tier 2 (continuous rule convergence):** the `firewall-reconciler`
now self-heals the drop rules for the sets it manages (blacklist + crowdsec) on
every tick, so *those* no longer need a one-shot migration on existing nodes.
This guard + the release audit remain the guardrail for firewall-shape changes
the reconciler does **not** converge — new port-accept rules, new sets, chain
re-ordering — and for non-firewall host-rendering changes generally.
