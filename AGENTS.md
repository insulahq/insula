# AGENTS.md — Insula Kubernetes Web Hosting Platform

> **Canonical agent instructions.** This is the single source of truth for any AI coding
> agent working in this repo (Claude Code, Codex, Cursor, Copilot, …). `CLAUDE.md` is a
> symlink to this file. It holds **durable rules + architecture only** — point-in-time work
> logs and changelog-style history live elsewhere (`CHANGELOG.md`, git log).

## Project Overview

Kubernetes-based multi-tenant web + mail hosting platform. Targets 50–100 tenants on
self-managed k3s clusters (cloud VPS, lean monthly budget).

**Status: IN PRODUCTION.** Treat every change as reaching a live cluster with real tenants —
production moves only when the operator pulls a signed release, but "not released yet" is not
a safety net. Open follow-ups: `docs/roadmap/ROADMAP.md`.
**Open source:** ships publicly under AGPL — design every decision through an OSS lens (see *No vendor lock-in*).

---

## Golden Rules (read first)

The six that prevent the most damage. Each is expanded below.

1. **Isolate code work in a dedicated git worktree** (`.claude/worktrees/<topic>`), never the live
   working tree. Other agents edit the repo and clusters in parallel — never `git add -A`.
2. **Prove it with a real end-to-end run** against a running system before claiming done.
   Unit tests hide cluster bugs.
3. **The repo is PUBLIC.** Never commit live hostnames, mailbox addresses, IPs, or secrets —
   redact to `example.test` / `<apex>`. Force-push and branch deletion are ruleset-blocked, so a
   leaked commit needs the operator to clean up.
4. **Don't change mail cert strategy or mail port-exposure without asking** — the HAProxy
   DaemonSet is the intended HA path.
5. **Forward-fix, never revert code to dodge a cluster-apply error.** Rebase before any `main` push;
   never `--force` on a non-fast-forward.
6. **New components default to the latest stable upstream release** — an older pin needs an
   explicit reason in the commit message *and* an inline comment.

---

## Working Agreements

The hard-won rules. Violating these is how past sessions broke things.

### Worktrees & parallel agents
- All code work happens in a dedicated worktree (`.claude/worktrees/<topic>` or an isolated
  worktree per agent). Use canonical branch names; clean up when the task merges.
- Fresh worktrees have an **empty `node_modules`** — symlink it from the main checkout before
  `typecheck` / `test` / `build`, or tooling fails confusingly.
- Multiple agents mutate the repo and live clusters concurrently. **Never `git add -A`** — stage
  explicit paths only. Don't assume the working tree is yours alone.

### Verification & E2E discipline
- **Real E2E before "done":** drive the full user flow via `curl` + `kubectl` (and a real browser
  for UI). `./scripts/smoke-test.sh` checks API compatibility after deploy; `make smoke` checks
  cluster networking after infra changes.
- For UI bugs, drive the **exact path the operator drives** — cookie + ingress + NetworkPolicy +
  endpoints. Every admin/tenant-panel button, modal, and iframe must be exercised in a real browser.
- Integration scenarios **end with `curl`/`openssl` against the user-facing endpoint** and assert
  user-visible outcomes. Never claim "integration tested" without the real harness
  (`scripts/integration-*.sh`).
- Treat a tenant-bundle `status: partial` as a **FAILED** test — assert `== "completed"`, never
  silently accept `partial`.
- Run TypeScript + security + a quick `grep` review **before** pushing. The deploy loop is too slow
  to debug in.
- After a deploy, hand back a short **UI verification checklist**.

### Git & PRs
- **Default to commit + push at task end** without being asked.
- **Always `fetch` + `rebase` before pushing.** Code work lands on the **`development`** branch (the
  DEV cluster's Flux source); `build-deploy` auto-pins images on every push to `development`, so a
  manual push must rebase first. Promote `development → main` by reviewed PR — `main` has no
  auto-pin. Never `--force` a non-fast-forward. (ADR-053.)
- Conventional-commit messages (`feat|fix|refactor|docs|test|chore|perf|ci`). Attribution is
  disabled globally — no co-author trailers. For PRs, analyze the **full** commit history
  (`git diff <base>...HEAD`), not just the latest commit.
- **Never chain `cd` with another command** (chained `git` subcommands are fine). A pre-commit hook
  blocks `git commit` when the command line contains any `-n` / `--no-*` token — write the message
  to a file and use `git commit -F <file>` as a separate call.
- **Never revert code** to work around a cluster-apply error — forward-fix.

### Public-repo hygiene & secrets
- This repo is **public open source**. Redact every live identifier (mailbox, hostname, IP, node
  name, admin password) to `example.test` / `<apex>` in commits, PRs, and comments.
- No hardcoded secrets — env vars or the secret manager only. Validate required secrets at startup.

### Keeping components current (standing rule)
Version bumps are routine work, not a separate project. The trackers find what is due; they do
not bump the pins in manifests, `bootstrap.sh` or the backend — the session does.
- **At the start of every work session, and before any release cut**, read the two rolling
  issues: *🔭 Component watch — open items* (label `component-watch`) and *🛡 Image scan —
  fixable HIGH/CRITICAL* (label `image-scan`). For a current view run
  `GITHUB_TOKEN=$(gh auth token) scripts/component-watch.sh --latest`.
- **Fold in every component that is `←behind`** (out of its soak, not held) as part of the
  session's work: read the upstream tag diff, not only the notes; give a `bootstrap.sh` pin its
  host migration (`scripts/new-host-migration.sh`); test on DEV, and on staging for host
  migrations; write the CHANGELOG entry; update `security/components.yaml`.
- **Respect the soak and the holds.** A release younger than 7 days (14 for a new major) waits
  unless it fixes a security advisory that affects us. A `watch.hold` keeps its version until its
  reason no longer holds — check the reason, lift the hold in the same change.
- **A fixable CRITICAL in the image scan** is upgraded away, or triaged in
  `security/cve-ledger.yaml` with the reachability check behind the verdict, scoped
  (`trivy_scope`) to the image it was checked for.
- Cutting the release that ships the bumps still needs the operator's OK.

### Build & local-dev gotchas
- `packages/api-contracts` rebuild needs **`tsc --build --force`** — a plain `npm run build` honors
  a stale `tsbuildinfo` and emits **0 files**.
- Admin/tenant panels: edit **`nginx.conf.template`**, not `nginx.conf` — the entrypoint `envsubst`s
  the template and overwrites `default.conf` at startup.
- Local dev goes through **`./scripts/local.sh`**, never raw `docker compose`.
- `npx` is broken in this environment (exits 216) — call `node_modules/.bin/<tool>` directly.
- Inline shell inside **Flux-rendered YAML** must escape `${VAR}` as `$${VAR}` — `postBuild.substituteFrom`
  silently eats unescaped ones.
- Email-domain TLDs are alpha-only (Zod strictness) — keep test fixtures valid.
- **Zod is v4.** The issue object has no `received` field — the received value appears
  only inside the message text, so code that classifies "field absent" vs "field wrong"
  must read the input at the issue path, not match the message.
- Every script that writes to `/tmp` must `trap … EXIT` clean up — tmpfs leftovers pin node RAM.

### Cluster / infra invariants & safety
- **Never `kubectl rollout restart` on a Flux-managed cluster.** Flux treats the restart annotation
  as git drift and scales the new ReplicaSet back to 0. Go through git, or delete the pod and let the
  ReplicaSet recreate it from the current template.
- Always provision via **`./scripts/bootstrap.sh`** — never raw `curl get.k3s.io`.
- New cluster peers MUST be pre-enrolled via the **`ClusterPendingPeer` CR** (or admin UI). A manual
  `peer-firewall-add` is reverted by the reconciler in ~5s; bootstrap `--pre-enroll-peer` only
  affects the node being installed.
- If a deployed feature "doesn't work," **first check `kubectl get rs` for `ReplicaFailure`**
  (usually a quota block) before blaming the build or buildkit cache.
- **STOP before any DROP / recreate on a system PVC** — enumerate snapshots and bundles first.
- **A `bootstrap.sh` infra-version-pin bump (`K3S_VERSION`, `CALICO_VERSION`, `LONGHORN_VERSION`,
  `TRAEFIK_CHART_VERSION`, `CNPG_CHART_VERSION`, `snap_ver`, …) reaches FRESH installs ONLY.** Existing
  clusters are upgraded **in place by a per-release host-migration** (`platform/host-migrations/<ver>/NNNN-*.sh`,
  ADR-045 W10c) — embedded in the signed `platform-ops` binary, run host-side by the `platform-ops
  host-config` converger in `enforce` mode; **NOT by Flux/RC** (Flux only applies app overlays). Author one
  with `scripts/new-host-migration.sh <name>` (idempotent, `# idempotent:`/`# allow-paths:` headers). CI guard
  `ci-migration-coverage.sh` **fails any pin, firewall-shape, bootstrap systemd-unit or bootstrap
  helm-values change with no matching host-migration** (refresh `scripts/.firewall-shape.sha256` via
  `--update-baseline`). A helm **values file** is only covered when its heredoc delimiter ends in
  `VALUES` — rename the heredoc, never loosen the guard. k3s is the exception (`platform-ops cluster
  upgrade`, SUC Plans).
- Every operator-facing failure renders an `OperatorError` via `<ErrorPanel>`.

### UI/UX conventions
- Every UI element needs a `dark:` variant.
- Env-var edit UX must match the resource-edit pattern (spinner, modal close, pending state).

---

## Monorepo Structure

```
packages/
  api-contracts/          # Shared Zod schemas + TypeScript types (SINGLE SOURCE OF TRUTH)
backend/                  # Node.js/Fastify management API (port 3000)
frontend/
  admin-panel/            # React 19 + Vite + shadcn/ui (port 5173)
  tenant-panel/           # React 19 + Vite + shadcn/ui (port 5174)
k8s/
  base/                   # Kustomize base manifests
  overlays/               # development (DEV cluster), staging, production (ADR-053)
  components/             # reusable Kustomize components (auth gates, …)
scripts/                  # Utility + bootstrap + integration scripts
docs/                     # architecture/ + operations/ + features/ + development/ (current),
                          # roadmap/ (planned)
```

**File organization:** feature/module-based (`backend/src/modules/<feature>/`). Prefer many small,
focused files (200–400 lines typical) over few large ones. Prefer new objects over mutation.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Backend | Node.js 22 + Fastify 5 + TypeScript 6 |
| ORM | Drizzle ORM (PostgreSQL) |
| Database | PostgreSQL 18 via CNPG (platform DB `platform`; tenant add-on DBs are per-tenant MariaDB/PostgreSQL). Cache is in-memory LRU (no Redis) |
| Frontend | React 19 + Vite + TypeScript + Tailwind CSS + shadcn/ui |
| State | TanStack Query (server), Zustand (client) |
| Testing | Vitest + React Testing Library + Playwright |
| Auth | JWT (Bearer tokens) + passkeys; any external OIDC provider (Dex = dev/staging test IdP only) |
| CI/CD | GitHub Actions + Flux v2 |
| Container Registry | GHCR |
| K8s | k3s + Calico CNI + Traefik v3 (ADR-038) |

## Build & Dev Commands

```bash
# Backend (backend/)
npm run dev              # dev server, hot-reload
npm run build            # tsc compile
npm run lint             # ESLint
npm run typecheck        # tsc --noEmit
npm run test             # Vitest (all)
npm run test:unit        # unit only
npm run test:integration # integration (requires DB)
npm run db:migrate       # run migrations
npm run db:generate      # generate migration from schema changes

# Frontend (frontend/admin-panel  |  frontend/tenant-panel)
npm run dev | build | lint | typecheck | test

# Local stack (Unraid/DinD)
./scripts/local.sh ...   # ALWAYS go through local.sh, not raw docker compose

# Post-deploy verification
./scripts/smoke-test.sh  # API compatibility (run after every deploy)
make smoke               # cluster-network smoke (run after any infra/k3s/Calico/netpol change)
```

---

## Architecture & Conventions

### API conventions
- **Prefix:** `/api/v1/`
- **Response envelope:** `{ data, pagination, error }` (see `docs/architecture/API_ERROR_HANDLING.md`)
- **Pagination:** cursor-based, `limit` max 100 (enforced by `MAX_PAGE_LIMIT` in api-contracts)
- **Error codes:** `SCREAMING_SNAKE_CASE`
- **Auth:** JWT Bearer with claims `sub, role, exp, iat`; `role` is one of `super_admin`, `admin`,
  `billing`, `support`, `read_only` (operators) or `tenant_admin`, `tenant_user` (tenant panel)
- Response field names are **camelCase** (Drizzle convention).

### Shared API contracts (CRITICAL)
All API input/output types are defined in **`@insula/api-contracts`** — the single source of truth.
```
packages/api-contracts/src/  → one module per API area (auth.ts, tenants.ts, domains.ts, …);
                               shared.ts (envelopes, PaginationParams); index.ts (re-exports)
```
1. ALL API types MUST live in `@insula/api-contracts`. Backend validates with these Zod schemas;
   frontends use `z.infer<typeof schema>`.
2. **Never** define API types locally in backend `schema.ts` or frontend `types/api.ts` — those are
   thin re-exports only.
3. Rebuild with `tsc --build --force` after editing schemas (stale tsbuildinfo → 0 files).
4. Frontends import `MAX_PAGE_LIMIT`; `apiFetch` sets `Content-Type: application/json` only when a
   body exists.
> *Why:* parallel agents kept producing incompatible types — shared contracts make those compile errors.

### Ingress routing — direct A/AAAA
Every route — apex, subdomain, **and wildcard** — resolves with **`A`/`AAAA` records pointing
straight at the ingress IP(s)**, one record per ingress-capable address and family:
```
blog.example.test → A/AAAA → <ingress IP(s)>
*.sites.example.test → A/AAAA (wildcard) → <ingress IP(s)>
```
- Don't add a per-route CNAME hop (a synthetic `<slug>.<ingress_base_domain>` name in a shared
  zone): operators find those names opaque, and every route uses the default ingress node, so
  the hop buys nothing.
- **Trade-off:** when the ingress addresses change, the owned records must be rewritten — one
  **`refreshRouteDnsForDomain`** (admin/tenant "Refresh route DNS", `POST …/refresh-route-dns`)
  per primary-mode domain. `createRoute` + `autoProvisionRouteDns` share
  `provisionIngressAddressRecords`, so create/refresh stay symmetric.
- Managed and manual DNS records both default to **TTL 3600** (`provisionManagedRecord` for managed ones).
- **`ingress_routes` is the single source of truth** for all Ingress rules — the reconciler builds
  K8s Ingress from it, not from `domains.workloadId`. (`ingress_routes.ingress_cname` is
  display-only; it does not drive DNS.)
- Platform settings: `ingress_default_ipv4/ipv6` (the ingress addresses); `ingress_base_domain`
  is the platform's own apex for admin, mail and the other platform hosts — tenant routes never
  point at it.

### Deployment & GitOps
- **Single k3s cluster** on cloud VPS (no hybrid/home-server split). Scale by adding worker nodes.
- **Longhorn from day one** (replica=1 on single node) for a consistent StorageClass.
- **Runtime config injection:** frontends `envsubst` at container startup (not build-time `VITE_`
  vars) — build once, deploy anywhere.
- **GitOps (ADR-053):** `development` is the **upstream integration branch** — the DEV cluster
  (`--env dev`) auto-deploys every push to it (`build-deploy` builds + pins images directly on
  `development`). Code promotes **`development → main` by reviewed PR** after DEV testing; **no
  cluster tracks `main`**. Releases are **cut manually** from `main`
  (`cut-release.sh [--prerelease]`, which stamps the staging+production overlay image pins so the
  signed tag is self-describing). **STAGING** (`--env staging`) auto-follows the newest RC/stable
  tag via Flux `ref.semver: ">=0.0.0-0"`; **PRODUCTION** (`--env production`) uses the
  **admin-controlled pull model** — signed CalVer releases verified on-node (openssl against
  `/etc/platform/cosign.pub`) by `platform-ops`. Guard: `ci-gitops-structure-check.sh`. Specifics in
  ADR-053 + `docs/development/`.
- **Domain placeholders:** every overlay uses `${DOMAIN}`, resolved at apply time by Flux
  `postBuild.substituteFrom` (`ConfigMap/platform-cluster-config`) or `bootstrap.sh`. Never bake a
  literal apex into manifests — a CI guard (`ci-no-pinned-domains.sh`) rejects it.

### External dependencies (ADR-022 / ADR-025 / ADR-026)
These are **separate projects** — this platform only consumes their APIs, with configurable
endpoints in the admin panel. Do not add their deployment concerns here.
- **DNS:** PowerDNS REST API · **VPN mesh:** NetBird (or any WireGuard-style underlay) ·
  **IAM/Auth:** any external OIDC issuer.
- **Backbone** (`github.com/insulahq/backbone`) is the sister project that deploys those three
  — provider-agnostic Ansible over two geographically separated nodes: PowerDNS (native mode,
  read-write on both), NetBird management/signal/relay, and **Zitadel** as the central IAM,
  plus its own PostgreSQL HA / Traefik / Gatus / OpenZiti / restic layer. It is the reference
  deployment, **not a requirement** — keep every integration endpoint-configurable.
- **Dex is a TEST IdP, not the production answer.** `db/seed.ts` registers it only when
  `NODE_ENV !== 'production'`, it ships in the `development`/`dind`/`staging` overlays only,
  and CI guard `ci-no-dex-in-production.sh` fails a production overlay that includes it. Real
  deployments point at an external issuer (Zitadel via Backbone, Keycloak, Authentik, …). Do
  not write docs or code that treat Dex as the platform IdP.
- **Catalog:** one unified catalog model of mixed entry types fed by one or more catalog
  repositories. The default **Official Catalog** (`github.com/insulahq/application-catalog`) is
  seeded active and removable and ships **primitives only** — runtimes, databases, services, static.
  Self-contained **app stacks** (WordPress/Nextcloud/Gitea/…) live in the separate, **opt-in**
  `github.com/insulahq/application-catalog-community` repo (not seeded; admins add it under
  **Applications → Repositories**). Rationale: keep the default catalog lean, first-party, and
  hardenable — every Official image is one we build/control. Custom containers (ADR-036,
  bring-your-own image) are a separate, non-catalog path.

### DNS provider groups
Domains bind to a provider **group**; a group holds servers with `role` (`primary`/`secondary`) and
`ns_hostnames`. Record CRUD syncs to the group's primary; zone creation goes to all members. Self-
hosted (PowerDNS/BIND) and cloud (Cloudflare/Route53) both fit the abstraction (ADR-022).

### Admin-UI auth gate (platform_ui_gate)
Sign-in and refresh set three HttpOnly, Secure cookies (`auth/session.ts`): **`platform_session`**
(the access JWT; host-only, `SameSite=Lax`), **`platform_refresh`** (host-only, `SameSite=Strict`,
`Path=/api/v1/auth`) and, for admin-panel operators, **`platform_ui_gate`** — a gate-only token
(`use: 'admin_ui_gate'`) that every API verifier refuses (`assertAccessToken`). Only the gate cookie
may span subdomains: `SESSION_COOKIE_DOMAIN=.<apex>` (set in every overlay, because the Stalwart web
admin lives on `stalwart.<apex>`) gives it `Domain=.<apex>; SameSite=Lax`. The Traefik forwardAuth
gate (`GET /auth/verify-admin-session`) reads the gate cookie, else the session cookie, then the
account's CURRENT role and status from the database, and admits per UI (`auth/admin-ui-gate.ts`):
Longhorn `admin`+, Stalwart web admin `support`+, VMUI read-only for `billing`/`support`.
- Mutating endpoints use `authenticate` (**Bearer-only, no cookie fallback** — CSRF-safe; don't add
  one). Only idempotent read gates use `authenticateSession`.
- Every Ingress exposing an admin-only UI MUST be labelled `insula.host/admin-ui: "true"` **and**
  include exactly one auth-gate Kustomize component:
  `k8s/components/admin-auth-gate-cookie` (platform_session) or `…-oauth2` (oauth2-proxy + Dex). CI
  guard `ci-admin-auth-check.sh` fails the build on an admin-ui Ingress with no gate.

### No vendor lock-in
Configurable, never hardcoded. NetBird is **one** mesh-VPN option (the `--cluster-network-cidr`
pattern works for any underlay); no NetBird/Hetzner-specific code paths in services or manifests
beyond opt-in convenience flags. Keep DNS behind the provider-group abstraction so swapping providers
is config-only. The platform targets Kubernetes (k3s/vanilla) — that's the substrate, not lock-in.

---

## Feature Subsystems (operational invariants)

**Tenant lifecycle hook registry (ADR-033).** Every state transition (`active`/`suspended`/
`archived`/`restored`/`deleted`) dispatches a topo-sorted set of `LifecycleHook`s, persists each run
to `tenant_lifecycle_hook_runs`, and a 2-min scheduler retries failed `retry`-status hooks with
backoff. *Add a hook:* create `backend/src/modules/tenant-lifecycle/hooks/<name>.ts` + a
`register*Hook()` with a module-local `_registered` guard, wire it into
`hooks/index.ts:registerAllLifecycleHooks()`. *Add a transition kind:* edit `Transition` in
`registry/types.ts`, extend the migration enum, add an `applyXxx()` in `cascades.ts`. Kill-switch for
fallback-less hooks: `LIFECYCLE_HOOK_<NAME>=disable` (outages only).

**SYSTEM tenant + reserved hostnames (ADR-040).** A single `tenants.is_system=TRUE` row (partial
unique index enforces "at most one") is self-healed on every bootstrap/startup by
`system-tenant/bootstrap.ts`. It owns the apex domain row and `_system@<apex>` mailbox admin, and
**cannot be suspended/archived/deleted** (service guards + a `order:1, blocking:abort` hook + SQL
filters). Reserved platform subdomains are refused at domain/DNS-record creation with HTTP 409
`RESERVED_PLATFORM_HOSTNAME` (5s TTL cache; CI guard `ci-system-tenant-check.sh`).

**Admin node-terminal (ADR-041).** `super_admin`-only one-shot privileged Pod →
`nsenter`-into-PID-1 host shell on a target node. 30-min step-up freshness gate (OIDC-only users get
`STEP_UP_UNAVAILABLE 409`); 256-bit single-use 60s `wsToken`. Feature flag `node-terminal-enabled`
(ON in all environments incl. production, by operator decision; HA-safe: `wsToken` is
validated against the Postgres `node_terminal_sessions` table, so any replica serves any session). CI guard `ci-node-terminal-check.sh` (12 invariants). Runbook:
`docs/operations/NODE_TERMINAL.md`.

**Security / firewall / node hardening** — `/settings/security-hardening` (super_admin),
read-mostly. Driven by the `security-probe` DaemonSet (read-only host mounts, drops ALL caps). SSH
lockdown via `bootstrap.sh --ssh-via-mesh <iface>` (opt-in). Runbook:
`docs/operations/SECURITY_HARDENING.md`. CI guards `ci-firewall-check.sh`, `test-ssh-via-mesh.sh`.

**Secrets lifecycle.** `bootstrap.sh` writes an age-encrypted Tier-1 bundle to
`/var/lib/hosting-platform/bundles/`. `make secrets-fetch HOST=…`, `make secrets-restore BUNDLE=… KEY=…`.
Emergency admin reset: `scripts/admin-password-reset.sh --email <addr> --random`. Full model:
`docs/operations/SECRETS_LIFECYCLE.md`.

**HA mode.** Postgres is CNPG-managed from first install (default `instances: 1`). Apply-HA scales
CNPG 1↔3 + Longhorn 1↔3 replicas + stateless Deployments 2↔3 with topologySpread — single-button,
reversible. `docs/architecture/HA_MODE.md`.

**Cluster firewall.** Three modes — `cidr` (mesh/VLAN), `set` (HA, reconciled from kube-API by
`firewall-reconciler`), `single`. All control-plane ports are scoped, never `0.0.0.0/0`; dual-stack.
`docs/operations/CLUSTER_NETWORK.md`; CI guard `ci-firewall-check.sh`.

**Mail.** Stalwart-based. Mail TLS via **Traefik → `stalwart-mail-acme` ClusterIP :80 → Stalwart
http-acme** (not HAProxy). Don't change cert strategy or port-exposure mode without asking. Webmail:
Bulwark (JMAP-native) coexists with Roundcube; `platform_config.default_webmail_engine` selects the
default. Feature-visibility flags `webmail_show_{contacts,calendar,files}` are **CSS-only** — DAV
endpoints stay reachable for native clients. Webmail docs: `docs/features/BULWARK_WEBMAIL.md`.

**Supported OSes.** Tier-1: Debian 12/13, Ubuntu 22.04/24.04 LTS. Tier-2: RHEL/Rocky/Alma 9, CentOS
Stream 9/10, Amazon Linux 2023. `bootstrap.sh` dispatches apt vs dnf via `OS_FAMILY`; fails fast on
EOL/unsupported. Matrix harness: `scripts/test-bootstrap-os-matrix.sh`.

---

## Key Documentation
- Architecture: `docs/architecture/PLATFORM_ARCHITECTURE.md`
- Database schema: `docs/architecture/DATABASE_SCHEMA.md`
- API spec: `docs/architecture/MANAGEMENT_API_SPEC.md`
- Error handling / pagination: `docs/architecture/API_ERROR_HANDLING.md`, `…/API_PAGINATION_STRATEGY.md`
- ADRs: `docs/architecture/adr/ARCHITECTURE_DECISION_RECORDS.md`
- Roadmap (open follow-ups): `docs/roadmap/ROADMAP.md`
- Operations runbooks: `docs/operations/` (tenant backup, secrets, cluster network, node terminal, security hardening, …)

> **Where history lives:** this file is durable rules + architecture. Dated, PR-by-PR work history is
> not kept here — see `CHANGELOG.md` and the git log.
