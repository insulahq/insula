# Release source

The release source is where a cluster looks for new releases, reads their
release notes, and where every server downloads the signed `insula` binary
from. By default that is the GitHub repository `insulahq/insula`. You can point
a cluster at a fork on GitHub, or at a **release mirror** you host yourself.

Every release is checked against the platform's signing key, whichever source
it comes from. A mirror can only serve what the release pipeline signed: a
changed binary or manifest is refused, by the version poller and by every
server. The signed manifest also names the SHA-256 of every file its release
publishes, so a binary of another release, served under this release's
version, is refused too. Choosing a source decides how releases travel, not
which ones are trusted.

!!! note "What still comes from GitHub"
    The release source covers new-release discovery, release notes, the
    `insula` binary on every server, and what a joining node downloads. In this
    release the cluster still fetches its manifests (the Flux source) from
    GitHub and its container images from GHCR; moving those is planned.

## See and change the source

**Platform Settings → Updates → Release source** shows the source in use and
where it came from:

| Shown as | Meaning |
|---|---|
| saved setting | Someone saved it here (or bootstrap's `--release-source` did) |
| from the PLATFORM_RELEASES_REPO environment variable | An overlay patch on platform-api sets it; a saved setting overrides it |
| default | Nothing was configured: GitHub `insulahq/insula` |

Until a source is saved, each server keeps its own fallback: its
`PLATFORM_OPS_REPO` environment variable if set, else the default. Saving a
source here overrides that on every server.

To change it (super_admin only):

1. Click **Change** and choose **GitHub repository** (`owner/name`) or
   **Own mirror (https)** (the URL of the folder that holds `index.json`).
2. Click **Check source**. The platform reads the source the way the version
   poller does: the release list, the newest release your cluster would take,
   and its signature. It saves nothing. A source whose newest release does not
   verify says so here, before any server depends on it.
3. Click **Save** and confirm it is you. The platform saves the source, tells
   every server, and checks the new source on its next poll.

If the setting saved but the servers could not be told, the card says *Save
again to retry*. The platform also retries when platform-api restarts. Until
then, servers keep downloading from the previous source.

A mirror URL must use `https://`, carry no user name, password, query or
fragment, and must not point at the machine itself (`localhost`, `127.0.0.1`,
`::1`) or a link-local address. Private addresses, such as a mirror on your
mesh network, are fine.

## Run a release mirror

A mirror is a plain folder served over HTTPS by any web server:

```text
index.json                         the releases it holds
v2026.12.5/release-manifest.json   + .sig
v2026.12.5/insula-linux-amd64      + .sig
v2026.12.5/insula-linux-arm64      + .sig
v2026.12.5/join-node.sh            releases that publish it
v2026.12.5/RELEASE_NOTES.md
```

`insula release mirror` fills it. It downloads each release, checks every file
against the signing key and against the SHA-256 the release names, and only
then moves it into place and lists it in `index.json`. Serve the folder as it
is: the web server only needs to read it.

```bash
insula release mirror --to /srv/insula-releases --keep 5
```

| Option | Default | |
|---|---|---|
| `--to <dir>` | (required) | The mirror folder; created if missing |
| `--from <owner/repo\|https://…>` | `insulahq/insula` | Mirror a fork, or another mirror |
| `--keep <N>` | 5 | Hold the newest N releases |
| `--prereleases` | off | Include release candidates, for a staging cluster |
| `--prune` | off | Remove releases that are no longer among the newest N. A run where a release failed, or the source listed nothing, prunes nothing |
| `--key <path>` | `/etc/platform/cosign.pub` | The signing key; pass it on a machine that is not a cluster node |

Run it on a schedule, for example from a systemd timer every hour. A run only
downloads releases the mirror does not hold yet, and an interrupted run leaves
the previous mirror intact. `GITHUB_TOKEN`, when set, raises GitHub's rate
limit; it is never sent to a mirror.

### A mirror behind a private CA

Servers trust their operating system's certificate store for a mirror, so add
your CA there (`update-ca-certificates` or `update-ca-trust`). platform-api and
the version poller trust the `platform-extra-ca-trust` secret in the `platform`
namespace, which bootstrap's `--trust-ca <pem>` fills.

## Set the source at install time

```bash
insula bootstrap --domain example.test --release-source https://releases.example.test/insula
```

`--release-source` takes an `owner/repo` or a mirror URL. This server
downloads its own `insula` binary from it, and platform-api adopts it as the
saved setting when it first starts. A joining server is refused the flag: it
uses the cluster's source. On a cluster that already has a source, the flag
changes nothing: change it under Platform Settings → Updates.

## Joining a node

The join command (Security → Network trust → Pending peers → **Get bootstrap
command**) follows the source too. With a mirror, the new node fetches
`join-node.sh` and the `insula` CLI from `<mirror>/v<version>/`, and needs no
access to GitHub. The panel reads the release's signed manifest first, and the
command carries the CLI's SHA-256 from it, so the new node refuses any other
binary.

The panel renders the command only when the release names the same
`join-node.sh` this cluster runs. A mirror serves the copy the release
published, and the command checks the script against the cluster's own copy, so
the two must agree. A DEV build whose join script changed since its release
cannot join from a mirror; switch the source to GitHub for that join.
