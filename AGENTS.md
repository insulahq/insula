# AGENTS.md — Insula Kubernetes Web Hosting Platform

> Canonical instructions for any coding agent (Claude Code, Codex, Cursor, Copilot, …);
> `CLAUDE.md` is a symlink. This file holds only what applies to almost every task. Rules for one
> directory live in the nearest nested `AGENTS.md`, which your tool loads when you work there;
> procedures live in `docs/agents/` — read one before its trigger (table below).

Kubernetes-based multi-tenant web + mail hosting platform: 50–100 tenants on self-managed k3s
(cloud VPS, lean monthly budget). **IN PRODUCTION:** treat every change as reaching a live cluster
with real tenants. Production moves only when the operator pulls a signed release, but "not
released yet" is not a safety net. Open source under AGPL — design every decision through an OSS
lens. Open follow-ups: `docs/roadmap/ROADMAP.md`.

## Golden Rules

1. **Isolate code work in a dedicated git worktree** (`.claude/worktrees/<topic>`), never the live
   working tree. Other agents edit the repo and clusters in parallel — never `git add -A`.
2. **Prove it with a real end-to-end run** against a running system before claiming done.
   Unit tests hide cluster bugs.
3. **The repo is PUBLIC.** Never commit live hostnames, mailbox addresses, IPs, node names or
   secrets — redact to `example.test` / `<apex>` in commits, PRs and comments. Force-push and branch
   deletion are ruleset-blocked, so a leaked commit needs the operator to clean up.
4. **Don't change mail cert strategy or mail port-exposure without asking** — the HAProxy
   DaemonSet is the intended HA path.
5. **Forward-fix, never revert code to dodge a cluster-apply error.** Rebase before any push;
   never `--force` a non-fast-forward.
6. **New components default to the latest stable upstream release** — an older pin needs an
   explicit reason in the commit message *and* an inline comment.

## Working Agreements

- **`PLAN.md` is the working checklist:** one `- [ ] step` per line under milestone headings, in
  the root of the main checkout (`/workspace/insula/PLAN.md`), git-ignored and never committed. From
  a worktree, edit it there by that full path; there is one copy. Keep it current: tick a step
  (`- [x]`) as soon as it is done and add new steps as they come up. Roadmap detail stays in
  `docs/roadmap/ROADMAP.md`.
- **Worktrees:** canonical branch names; clean up when the task merges. A fresh worktree has no
  `node_modules` — symlink `node_modules` and `backend/node_modules` from the main checkout before
  typecheck/test/build. Stage
  explicit paths only; the working tree is not yours alone.
- **Git:** code lands on **`development`** (the DEV cluster's Flux source; `build-deploy` auto-pins
  images on every push), so always `fetch` + `rebase` before pushing. `development → main` only by
  reviewed promote PR. Conventional commits (`feat|fix|refactor|docs|test|chore|perf|ci`), no
  co-author trailers. Default to commit + push at task end. For a PR, read the full
  `git diff <base>...HEAD`. **Never chain `cd` with another command** (chained `git` subcommands are fine). A pre-commit hook blocks
  `git commit` when the command line has any `-n` / `--no-*` token — write the message to a file
  and run `git commit -F <file>` as a separate call.
- **Before pushing:** run `scripts/ci-local.sh --quiet` (below) and a quick security `grep` review.
  The deploy loop is too slow to debug in.
- **Secrets:** none in code — env vars or the secret manager; validate required ones at startup.
- **All API types live in `@insula/api-contracts`** — never local types in backend or frontends
  (rules: `packages/api-contracts/AGENTS.md`).
- **Shell:** every script that writes to `/tmp` must `trap … EXIT` clean up (tmpfs leftovers pin
  node RAM). `npx` is broken here (exits 216) — call `node_modules/.bin/<tool>` directly.
- **Clusters:** never `kubectl rollout restart` on a Flux-managed cluster (Flux scales the new
  ReplicaSet back to 0 — go through git, or delete the pod). **STOP before any DROP / recreate on a
  system PVC** — enumerate snapshots and bundles first.
- **No vendor lock-in:** configurable, never hardcoded. DNS (PowerDNS API), VPN mesh and IdP (any
  OIDC issuer) are external projects consumed through configurable endpoints; Kubernetes is the
  substrate, not lock-in.

## Read before…

| Trigger | Read |
|---|---|
| the first task of a session, a release cut, or any version bump | `docs/agents/component-watch.md` |
| claiming done, or after a deploy (E2E + UI verification checklist) | `docs/agents/verification.md` |
| a promote PR, release cut, or overlay/Flux change | `docs/agents/release-and-promote.md` |
| any `kubectl`/`ssh`/`bootstrap.sh` action on a cluster | `docs/agents/cluster-operations.md` |
| designing a feature, or touching DNS, IdP, mesh, catalog, mail, HA or firewall | `docs/agents/architecture.md` |

Nested rules: `backend/`, `frontend/`, `k8s/`, `scripts/`, `packages/api-contracts/`,
`packages/ui-shared/`, and
`backend/src/modules/{auth,dns-servers,ingress-routes,node-terminal,system-tenant,tenant-lifecycle}/`.

## Monorepo Structure

```
packages/api-contracts/  # Shared Zod schemas + TS types (SINGLE SOURCE OF TRUTH for the API)
packages/ui-restore-cart/ # Shared restore-cart UI used by both panels
packages/ui-shared/      # Code both panels share (theme, tooltips, charts, ErrorPanel, account), as source
backend/                 # Node.js/Fastify management API (port 3000), modules/<feature>/
frontend/admin-panel/    # React 19 + Vite + Tailwind v4 (port 5173) — rules: frontend/AGENTS.md
frontend/tenant-panel/   # React 19 + Vite + Tailwind v4 (port 5174)
k8s/                     # base/, overlays/ (development, staging, production), components/
images/                  # first-party images (reconcilers, probes, gateways, tools)
platform/                # VERSION, cosign.pub, host-migrations/
scripts/                 # bootstrap, CI guards (ci-*.sh), integration harness (integration-*.sh)
e2e/                     # Playwright specs (playwright.config.ts at the root)
docs/                    # architecture/ (ADRs), operations/ (runbooks), features/, development/,
                         # roadmap/ (planned); agents/ (procedures for agents)
```

Organize by feature (`backend/src/modules/<feature>/`); many small files (200–400 lines) over few
large ones; prefer new objects over mutation.

## Tech Stack

Node.js 22 + Fastify 5 + TypeScript 6 · Drizzle ORM on PostgreSQL 18 via CNPG (platform DB
`platform`; tenant add-on DBs are per-tenant MariaDB/PostgreSQL; in-memory LRU cache, no Redis) ·
React 19 + Vite + Tailwind v4 (hand-written components, no shadcn/ui), TanStack Query, Zustand,
react-router 7, lucide-react · Vitest + React Testing Library + Playwright · JWT + passkeys, any
external OIDC issuer (Dex is a dev/staging test IdP only) · GitHub Actions + Flux v2 · GHCR ·
k3s + Calico + Traefik v3 (ADR-038) · Longhorn · Stalwart mail.

## Build, Test & Verify

```bash
scripts/ci-local.sh --quiet  # typecheck + lint + unit tests of changed workspaces + CI guards;
                             # prints failures and a one-line summary (--all: everything)
npm run test:e2e:smoke       # @smoke Playwright subset (~20 s) — targets: .claude/ui-review.md
# per workspace (backend/, frontend/admin-panel, frontend/tenant-panel):
npm run dev | build | lint | typecheck | test
npm run test:unit | test:integration     # backend; integration needs a DB
npm run db:migrate | db:generate         # backend
./scripts/smoke-test.sh      # API compatibility, after every deploy
make smoke                   # cluster networking, after infra/k3s/Calico/netpol changes
```

Key docs: `docs/architecture/PLATFORM_ARCHITECTURE.md`, `…/DATABASE_SCHEMA.md`,
`…/MANAGEMENT_API_SPEC.md`, ADRs in `docs/architecture/adr/`, runbooks in `docs/operations/`.
History lives in `CHANGELOG.md` and the git log, not here.
