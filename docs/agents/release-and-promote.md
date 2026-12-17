# Release, promote & GitOps (ADR-053)

**Read before:** a promote PR, a release cut, or any change to overlays or Flux wiring.
Full procedure: `RELEASING.md`; pipeline: `docs/operations/DEPLOYMENT_PROCESS.md`.

- **`development`** is the upstream integration branch. The DEV cluster (`--env dev`)
  auto-deploys every push to it; `build-deploy` builds and pins images directly on `development`,
  so a manual push must `fetch` + `rebase` first. Never `--force` a non-fast-forward.
- Code promotes **`development → main` by reviewed PR** after DEV testing. A promote is a tree
  snapshot, not a merge; **no cluster tracks `main`**, and `main` has no auto-pin.
- Releases are **cut manually** from `main` with `cut-release.sh [--prerelease]`, which stamps the
  staging + production overlay image pins so the signed tag is self-describing. A release cut
  needs the operator's OK.
- **STAGING** (`--env staging`) auto-follows the newest RC/stable tag via Flux
  `ref.semver: ">=0.0.0-0"`.
- **PRODUCTION** (`--env production`) uses the **admin-controlled pull model**: signed CalVer
  releases verified on-node (openssl against `/etc/platform/cosign.pub`) by `platform-ops`.
- Guard: `scripts/ci-gitops-structure-check.sh`. Specifics: ADR-053 + `docs/development/`.
- Before a cut, read the rolling tracker issues (`docs/agents/component-watch.md`).
