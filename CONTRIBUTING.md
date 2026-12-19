# Contributing to Insula

> **Insula does not accept outside contributions.** Issues, pull requests and
> feature requests are closed without action, and there is no support channel.
> Security reports are the exception: see [SECURITY.md](SECURITY.md).

This guide documents how the project itself is developed: the dev setup, the
conventions the CI enforces, and how releases are cut. It is published for
anyone who forks Insula under the [AGPL-3.0](LICENSE).

## Development setup

Requires **Node.js 22+**, and Docker for the backend integration suites.

```bash
git clone https://github.com/insulahq/insula.git
cd insula
npm install
npm run build -w @insula/api-contracts -- --force
scripts/ci-local.sh --quiet                          # typecheck, lint, unit tests, CI guards
npm run test:integration:docker -w @insula/backend   # integration suites on a throwaway Postgres
```

To work on the panels, run their dev servers against a running Insula: a test
server installed as below, or the multi-VM lab in
[docs/development/LOCAL_VM_LAB.md](docs/development/LOCAL_VM_LAB.md). Vite
proxies `/api` to `localhost:3000`, so forward the API there first:

```bash
kubectl -n platform port-forward svc/platform-api 3000:3000
npm run dev -w @insula/admin-panel      # http://localhost:5173 (tenant panel: 5174)
```

### The api-contracts build gotcha

`packages/api-contracts` is the **single source of truth** for all API types
(Zod schemas + inferred TypeScript types). The backend and both panels import
from `@insula/api-contracts`, so its `dist/` must be built before they
typecheck. It uses TypeScript project references, and a plain `npm run build`
**honours a stale `tsbuildinfo` and can emit nothing**. Always force it:

```bash
npm run build -w @insula/api-contracts -- --force
# or, if a worktree's circular bin symlink trips npm:
node node_modules/typescript/bin/tsc -b packages/api-contracts --force
```

Never define API request/response types in `backend/src` or `frontend/.../types`
— add them to `packages/api-contracts` and import them everywhere.

## Quality bar (CI-enforced)

Before pushing, run the same gates CI does:

```bash
npm run lint -w @insula/backend && npm run typecheck -w @insula/backend
npm run lint -w @insula/admin-panel && npm run typecheck -w @insula/admin-panel
npm run lint -w @insula/tenant-panel && npm run typecheck -w @insula/tenant-panel
npm run test -w @insula/backend         # Vitest
find scripts -name '*.sh' -print0 | xargs -0 shellcheck   # shell guards/harnesses
```

- **Tests:** unit + integration with Vitest; target **80%+ coverage** for new
  code (Phase 1 floor is 70%). New features and bug fixes land **with tests** —
  ideally written first (TDD).
- **Infrastructure guards:** `scripts/ci-*.sh` encode invariants (firewall,
  admin-auth gates, image-org fork-safety, …) and run in Infrastructure CI. If
  you add an invariant, add a guard and a `scripts/test-*.sh` harness.
- **Immutability & small files:** prefer new objects over mutation; keep files
  focused (≈200–400 lines, 800 max).

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/):

```
<type>: <summary>

<body — what & why>
```

Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `ci`.
A change that breaks operators or APIs MUST include a `### BREAKING` section in
the body and the CHANGELOG entry (see below) — the auto-upgrade path keys off it.

## Versioning & releases

The platform version uses **CalVer `YYYY.M.PATCH`** — e.g. `2026.6.1` (no
leading-zero month, so it stays valid SemVer and orders correctly under
`sort -V` / the `semver` library; **never compare versions as raw strings**). It
lives in `platform/VERSION`. Cadence is **ad-hoc**: a release is cut when
accumulated changes warrant it, not on a fixed schedule.

- Day-to-day PRs do **not** touch `platform/VERSION`; CI stamps a
  `<version>-<sha>` build for the dev cluster automatically.
- Bumping: same-month patch → bump `PATCH`; first release of a new month →
  `YYYY.M.1`. Pre-releases are `-rc.N`.
- Releases are cut manually from `main` with `scripts/cut-release.sh`
  (`--prerelease` for an RC). It promotes the CHANGELOG `[Unreleased]` section,
  bumps `platform/VERSION` and tags; pushing the tag runs
  `.github/workflows/release.yml`. A `### BREAKING` CHANGELOG section gates
  auto-upgrade.

## Branches

1. Work lands on `development`, the integration branch the DEV cluster deploys
   from (ADR-053). Use topic branches (`feat/…`, `fix/…`, `docs/…`) and rebase
   onto `development` before pushing; never force-push.
2. `development` is promoted to `main` by a reviewed PR once it has been tested
   on DEV; releases are cut from `main`.
3. Green CI (lint, typecheck, tests, infra guards) is required.
4. A local `pre-push` hook may lint+typecheck all workspaces — keep it; don't
   bypass with `--no-verify`.

## Issues

Issues are not accepted (see the top of this file). The tracker carries the
project's own automated reports, such as the component watch and the image
scan. For **security** vulnerabilities, do **not** open a public issue — follow
[SECURITY.md](SECURITY.md).
