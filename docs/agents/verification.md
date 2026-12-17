# Verification & E2E discipline

**Read before:** claiming a task done, pushing, or after any deploy.

## Before pushing

- `scripts/ci-local.sh --quiet` — typecheck, lint and unit tests of the workspaces your diff
  (committed and uncommitted) touches, plus the backend and infrastructure CI guards. Prints only
  failures and a one-line summary; `--all` runs everything. It cannot build images or reach a
  live PowerDNS, so watch every CI job to a terminal state after the push.
- Run TypeScript + security + a quick `grep` review **before** pushing. The deploy loop is too
  slow to debug in.

## Real E2E before "done"

- Drive the full user flow via `curl` + `kubectl` (and a real browser for UI).
  `./scripts/smoke-test.sh` checks API compatibility after deploy; `make smoke` checks cluster
  networking after infra changes.
- For UI bugs, drive the **exact path the operator drives** — cookie + ingress + NetworkPolicy +
  endpoints. Every admin/tenant-panel button, modal, and iframe must be exercised in a real
  browser. Quick UI pass: `npm run test:e2e:smoke` (the `@smoke` Playwright subset; point it at
  lab DEV with `BASE_URL`, `TENANT_URL`, `API_URL`, `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD`); full
  suite: `npm run test:e2e`. Where to run and how to sign in: `.claude/ui-review.md`.
- Integration scenarios **end with `curl`/`openssl` against the user-facing endpoint** and assert
  user-visible outcomes. Never claim "integration tested" without the real harness
  (`scripts/integration-*.sh`).
- Treat a tenant-bundle `status: partial` as a **FAILED** test — assert `== "completed"`, never
  silently accept `partial`.
- If a deployed feature "doesn't work," **first check `kubectl get rs` for `ReplicaFailure`**
  (usually a quota block) before blaming the build or buildkit cache.

## After a deploy

Hand back a short **UI verification checklist**: the specific pages, flows and expected
behaviours the user should check.
