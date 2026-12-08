# Configurable release source

> **Roadmap item [R49](ROADMAP.md#r49--configurable-release-source).** Status: P1 implemented (release source setting, both drivers, poller, service, self-upgrade, bootstrap, `insula release mirror`). P2 in part: the manifest names its commit and every published file's SHA-256, self-upgrade and the mirror check them, and each release publishes `join-node.sh`; a join follows the release source and checks the CLI against the manifest. The git pin is open: the commit ref as designed below was measured too costly (§3); P3–P4 open.

## Goal

An install can take its releases from somewhere other than
`github.com/insulahq/insula`: a self-hosted forge (Forgejo, Gitea), a plain
HTTPS mirror, or object storage. Pointing an install at that source is a
setting, not a code change.

Why it matters: today every install pulls its updates from GitHub, and most of
the update path hard-codes that. A GitHub outage stops updates. A GitHub action
against the organisation stops them for good. Moving the repository would
strand every install in the wild until it had first upgraded to a release that
knew the new address. With this in place, leaving GitHub (or riding out an
outage) is configuration plus a mirror.

**Terminology.** *Release source* means **where** releases are fetched from. It
is separate from the existing stable/prerelease selection
(`auto_update_include_prereleases`), which does not change.

## Non-goals

- **Moving the repository off GitHub.** This work is what makes such a move
  cheap; the move itself is a separate decision.
- **Fully air-gapped installs.** `bootstrap.sh` still downloads third-party
  pieces from their upstreams (the k3s installer, Calico, Helm, Flux, the CSI
  snapshotter, yq, age, rclone).
- **Catalog repositories.** These are already configurable: any URL that is not
  github.com is treated as a plain HTTP catalog (`shared/github-catalog.ts`).
- **The trust model.** The cosign key stays the only trust anchor. It is pinned
  on each host at `/etc/platform/cosign.pub` and baked into the backend image
  (`platform/cosign.pub`). A release source is transport and is never trusted:
  a tampered source fails verification just as a tampered GitHub release would.

## What an install fetches from GitHub today

| # | What | Fetched by | From | Configurable today |
|---|------|-----------|------|--------------------|
| 1 | Release list + signed `release-manifest.json` | version-poller CronJob, hourly (`platform-updates/poller/index.ts`) | `api.github.com/repos/<repo>/releases`; assets from `github.com` / `*.githubusercontent.com` (host allowlist) | `PLATFORM_RELEASES_REPO` (GitHub `owner/repo` only, through an overlay patch) |
| 2 | "Latest version" display + release notes | API (`platform-updates/service.ts`) | `api.github.com/repos/insulahq/insula/{releases/latest,tags,releases/tags/v…}` | **No.** Hard-coded, and it ignores `PLATFORM_RELEASES_REPO`, so a fork shows upstream's notes |
| 3 | `insula` binary + `.sig`, initial install | bootstrap `phase_platform_ops` (`scripts/lib/bootstrap-phases.sh`) | `github.com/<repo>/releases/download/v<ver>/` | Yes: `--platform-ops-release-base` (HTTPS base or a directory), `PLATFORM_OPS_REPO` |
| 4 | `insula` binary + `.sig`, self-upgrade | `platform-ops-update.service` → `self-upgrade/index.ts` | `github.com/<repo>/releases/download/…` (allowlist re-checked on every redirect) | **Effectively no.** Only via environment variables, and the unit sets none (deliberately: see its "no `EnvironmentFile=`" comment). The release base given to bootstrap is **not remembered**, so a mirrored install goes back to GitHub at its first self-upgrade |
| 5 | Join script + binary for a new node | `cluster-network/join-script.ts` (the admin "add server" command), `scripts/join-node.sh` | `raw.githubusercontent.com/<repo>/<ref>/scripts/join-node.sh`, then `github.com/<repo>/releases/download/…` | `PLATFORM_RELEASES_REPO` / `--repo` (GitHub only) |
| 6 | Platform manifests | Flux `GitRepository` (`hosting-platform-production` …), created by bootstrap; an upgrade re-pins only `spec.ref` (`platform-upgrades/flux-repin.ts`) | `https://github.com/insulahq/insula` | **No.** `REPO_URL` is hard-coded in `bootstrap.sh` |
| 7 | Platform container images | containerd on every node | `ghcr.io/insulahq/insula/*`, pinned **by tag** in the overlays | Partly. A k3s `registries.yaml` mirror works, and bootstrap keeps that file across a reinstall, but nothing writes it |
| 8 | Documentation links | `host-migration-status.ts`, the systemd units' `Documentation=` | `github.com/…` | Cosmetic |

## Design

### 1. One setting, two drivers

The release source is a `platform_settings` value with a strictly validated
shape:

```
release_source = { driver: "github", repo: "insulahq/insula" }            # default, today's behaviour
               | { driver: "http",   base: "https://releases.example.test/insula" }
release_git_url = "https://github.com/insulahq/insula"                    # default
```

- **`github`** keeps today's behaviour byte for byte: the Releases API plus
  asset downloads.
- **`http`** reads a static tree that any HTTPS server can serve: nginx,
  object storage, Forgejo/Gitea Pages, or a generic package registry. It needs
  no forge API:

  ```
  <base>/index.json                          { "releases": [{ "tag": "v2026.12.5", "prerelease": false }, …] }
  <base>/v<ver>/release-manifest.json(.sig)
  <base>/v<ver>/insula-linux-<arch>(.sig)
  <base>/v<ver>/join-node.sh                 (P2)
  <base>/v<ver>/RELEASE_NOTES.md
  ```

  `index.json` is an object, not a bare array, so fields can be added later
  without breaking older readers. A tag with a `-` suffix counts as a
  prerelease whatever the flag says. Redirects are followed only on the base's
  own host (and port): a mirror serves its files itself, and a redirect to
  another host is refused rather than re-checked. The GitHub token is never
  sent to an `http` source.

  A static tree is preferred to a third "forgejo" driver because it does not
  depend on any forge's release API, so it survives a change of forge. It also
  works from object storage, and it is trivial to mirror (`rclone sync`).

The setting is editable by `super_admin` only, under **Platform Settings →
Updates → Release source**. It
is guarded by a step-up freshness check (`auth/step-up-service.ts`, a new
purpose), because it decides where host
binaries come from, and every change is written to the audit log. The existing
`PLATFORM_RELEASES_REPO` / `PLATFORM_OPS_REPO` environment overrides keep
working for forks as the `github` driver's default `repo`.

### 2. Every consumer goes through it

- **Poller (1) and service (2)** share one `ReleaseSource` interface:
  `listReleases()`, `fetchAsset(tag, name)` and `releaseNotes(tag)`. The asset
  host allowlist is derived from the configured source: the GitHub hosts for
  `github`, exactly the base host for `http`. HTTPS is required.
  Loopback/link-local literals (`127.0.0.0/8`, `169.254.0.0/16`, `::1`,
  `fe80::/10`) are always refused, so the setting cannot reach cloud metadata
  endpoints. Private and CGNAT ranges are allowed, because a mirror on the mesh
  is the main use case. This also fixes the fork bug in (2).
- **Self-upgrade (4)** reads the source from the cluster, as it already reads
  its target version. The API reconciles a ConfigMap `platform-release-source`
  in the `platform` namespace from the setting. `self-upgrade` reads it with the
  same kubeconfig it already uses for `platform-version`. When the cluster is
  unreachable there is no target version anyway, so no host-side copy is needed.
  Only a **saved** source is projected: with nothing saved the ConfigMap is
  absent (the reconciler removes a stale one), so each host keeps its own
  fallback, `PLATFORM_OPS_REPO` then `PLATFORM_RELEASES_REPO` then the default.
  Writing the API's default there would override a fork that points its hosts
  elsewhere through their environment.
  The unit still sets no environment, so no new seam reaches the trust anchor.
  The worker kubeconfig's RBAC (`k8s/base/host-config-reader/rbac.yaml`) scopes
  `get` by `resourceNames`; the new ConfigMap has to be added there.
- **Bootstrap (3)** keeps `--platform-ops-release-base` and adds
  `--release-source` (P1) and `--release-git-url` (P2). Bootstrap cannot write
  the database setting itself, so it writes the ConfigMap with the annotation
  `insula.host/release-source-origin: bootstrap`; platform-api adopts such a
  ConfigMap as the saved setting once, when nothing is saved yet, and then owns
  it. An install that was bootstrapped from a mirror stays on it.
- **Private CAs.** The host binary adds the operating system's certificate
  store to Node's bundled roots before it fetches from an `http` source, so a
  mirror behind a private CA needs only the usual `update-ca-certificates`.
  platform-api and the version poller trust the `platform-extra-ca-trust`
  secret (bootstrap `--trust-ca`).
- **Join (5)**: the generated command fetches `join-node.sh` from the source
  (`<base>/v<ver>/join-node.sh`, or raw GitHub for `github`). It checks the
  script against a sha256 that the **signed manifest** carries, embedded in the
  command. Today a join trusts raw.githubusercontent.com for that script; after
  this change it does not need to trust any host.

### 3. The signed manifest pins what a mirror could swap

A mirror is only safe as transport if everything an install pulls is pinned by
something signed:

- **Git (6).** `release.yml` adds `"commit": "<sha of the tag>"` to
  `release-manifest.json` (done). The plan was for the upgrade re-pin to set
  `spec.url` from `release_git_url` and pin `spec.ref.commit` from the verified
  manifest, not only the tag. This would also close a gap that exists **today**:
  a moved tag on GitHub would currently be followed.

  **Measured on lab DEV, and set aside.** Flux gives `spec.ref.commit`
  precedence over the tag and fetches it with a full, unshallow clone, with no
  "nothing changed" shortcut, on every interval (source-controller
  `cloneCommit`). For this repository (about 5,000 commits, 93 MB for `main`)
  a commit-pinned source took 35 s, and source-controller's anonymous memory
  rose from 34–158 MiB to 519–608 MiB (`main` only, and all branches); its
  limit is 1 GiB. Bootstrap gives the source a 1-minute interval. A daily
  interval would bound how often that happens, but every upgrade, every
  source-controller restart and every interval would still take half a GiB on
  a node, and more as the history grows. Two cheaper ways to refuse a moved or
  forged tag are open:
  1. **Signed tags.** `cut-release.sh` signs each tag with an SSH key, and the
     cluster checks it with Flux's `spec.verify` (`mode: Tag`, the public key in a
     `.sshpub` secret). The clone stays shallow; the cost is one more key to hold.
  2. **A signed OCI artifact** instead of a git source. `release.yml` pushes the
     manifests as an OCI artifact and signs it with the existing cosign key; a
     Flux `OCIRepository` verifies it before anything is applied. A mirror then
     needs no git server at all, only the release folder and a registry (which
     §4 needs anyway). This is the larger change: production's source kind, the
     upgrade re-pin, rollback and bootstrap all move.
- **Images (7)**, only needed once a registry mirror is used. `release.yml`
  writes the digest of every platform image it builds into the manifest. The
  upgrade sets them as `digest` overrides on the Flux `Kustomization`
  (`spec.images`), so a tag swapped on a mirror cannot be pulled. The digests
  cannot go into the overlays at cut time, because `cut-release.sh` tags before
  `release.yml` builds the images.
- **The join script** is published with each release (done) and named in the
  manifest by its SHA-256, so a mirror holds a copy the release vouches for. The
  join command still checks the script against the platform-api image's own
  copy, which is the stronger anchor.

Manifest fields are optional on first release. An install enforces each pin
once it is present, and after one release cycle a missing pin is refused.

### 4. Registry mirror

When a registry mirror is configured, the host-config converger writes it into
the k3s `registries.yaml` for `ghcr.io`. With digests enforced (§3), the mirror
is untrusted transport, just like the release tree.

### 5. Running a mirror

This is operational and lives outside this repo's code path. Run it **off the
Insula cluster it serves**, so a cluster outage does not also take down the
source needed to repair the cluster.

- **Git:** a Forgejo/Gitea pull mirror of `insulahq/insula`.
- **Release tree:** `insula release mirror --to <dir>` downloads the newest
  releases from GitHub (or from another mirror), verifies every manifest and
  binary with the pinned key, writes each release into place only once it is
  complete and regenerates `index.json`. Run it on a timer; sync the folder
  elsewhere (`rclone sync`) if it should live in object storage. Because it
  builds the tree from any published release, `release.yml` does not publish a
  second copy.
- **Images:** `skopeo sync` of the platform images for each release, into any
  OCI registry. A pull-through cache is not enough, because it only holds what
  was already pulled.

## Compatibility and the transition

- **Nothing changes by default.** With no setting, every consumer behaves
  exactly as today.
- **The setting only matters on installs that run the release which ships
  it.** An older install has to upgrade from GitHub first. GitHub therefore
  stays a working source for at least as long as older installs exist. This is
  why the work comes **before** any decision to leave.
- Forks keep `PLATFORM_RELEASES_REPO` / `PLATFORM_OPS_REPO`.

## Risks accepted

- **Freeze.** A stale or hostile source can withhold new releases. It cannot
  forge one, and it cannot push a downgrade. The poller would record an older
  release that an index listed as newest, but the upgrade planner refuses any
  target that is not newer than the installed version (`blocked-not-newer`),
  and `self-upgrade` refuses a downgrade without `--force`. The
  Updates page shows the newest release the source has published, so an
  operator can see that a source has gone quiet.
- **A ConfigMap deleted by hand.** A missing ConfigMap is the normal state of an
  install with no saved source, so a host cannot tell a deleted one from none,
  and falls back to its default until platform-api restarts or the source is
  saved again. Fail-closed: a host that cannot reach GitHub fails its download.
- **A binary is not bound to its tag** (closed in P2). The signature covers the
  bytes only, so a mirror could serve an older, validly signed binary under a
  newer tag (a GitHub repo owner could too). The manifest now carries each
  published file's SHA-256, and self-upgrade and `insula release mirror` refuse a
  file the release does not name. A release from before P2 names none and is
  still installed on its signature alone.
- **Host-side fetch of an operator-chosen URL.** This is bounded by HTTPS, the
  refused address ranges, the size caps that already exist (1 MiB for a
  manifest, 300 MiB for the binary) and signature verification before anything
  is used.

## Phases

| Phase | Scope | Done when |
|-------|-------|-----------|
| P1 | `ReleaseSource` (github + http), setting + UI + audit, poller, service, self-upgrade via ConfigMap + RBAC, bootstrap `--release-source`, `insula release mirror` | Unit tests for both drivers. On lab staging, an install pointed at an `http` mirror polls, upgrades and self-upgrades its nodes |
| P2 | Manifest `commit` and each binary's sha256; re-pin sets `spec.url` + `spec.ref.commit`; self-upgrade checks the binary against the manifest; join script fetched from the source with its sha256 | A staging upgrade pins a commit; a tampered `join-node.sh` and a binary from another release are refused |
| P3 | Image digests in the manifest, `Kustomization.spec.images` overrides, `registries.yaml` mirror from the converger | A swapped tag on the mirror is not pulled |
| P4 | Acceptance | On lab staging, with egress to `github.com`, `*.githubusercontent.com` and `ghcr.io` dropped: the poller finds an RC, the upgrade applies, every node self-upgrades, a new node joins and release notes render. A default install with no setting behaves as before |

## Open questions

1. **Where the mirror runs** (Backbone nodes or other off-cluster hardware).
   This is an infrastructure decision; the code does not depend on it.
2. **Whether the default ever moves.** Making the mirror the default for new
   installs is a separate decision, taken after P4.
