# backend/ — Fastify management API

Applies to everything under `backend/`. Root `AGENTS.md` rules still apply.

## API conventions
- **Prefix:** `/api/v1/`
- **Response envelope:** `{ data, pagination, error }` (see `docs/architecture/API_ERROR_HANDLING.md`)
- **Pagination:** cursor-based, `limit` max 100 (enforced by `MAX_PAGE_LIMIT` in api-contracts)
- **Error codes:** `SCREAMING_SNAKE_CASE`. Every operator-facing failure is an `OperatorError`,
  which the panels render via `<ErrorPanel>`.
- **Auth:** JWT Bearer with claims `sub, role, exp, iat`; `role` is one of `super_admin`, `admin`,
  `billing`, `support`, `read_only` (operators) or `tenant_admin`, `tenant_user` (tenant panel).
  Mutating endpoints use `authenticate` (Bearer-only); see `src/modules/auth/AGENTS.md`.
- Response field names are **camelCase** (Drizzle convention).
- Input/output types come from `@insula/api-contracts` — never define API types in a module's
  `schema.ts` (thin re-exports only). Rules: `packages/api-contracts/AGENTS.md`.
- **Response contracts:** declare `config: { apiResponse: <schema of the whole 2xx body> }` on a
  route and `middleware/response-contract.ts` checks what goes over the wire. A mismatch is a 500 in
  tests and local dev, a warning in the log on a cluster; nothing is ever stripped. Prove a new
  contract with a test that answers real rows (`tenants/response-contract.integration.test.ts`):
  an empty list matches anything.
- **Zod is v4:** the issue object has no `received` field — read the input at the issue path to
  tell "field absent" from "field wrong", never match the message text.

## Commands
`npm run lint | typecheck | test | test:unit | test:integration | db:migrate | db:generate`
(integration needs a DB). Before pushing: `scripts/ci-local.sh --quiet` from the repo root.

## Subsystem notes (nested files)
`src/modules/auth/` (session cookies, admin-UI gate) · `src/modules/ingress-routes/` (direct
A/AAAA routing) · `src/modules/dns-servers/` (provider groups) · `src/modules/tenant-lifecycle/`
(hook registry) · `src/modules/system-tenant/` (SYSTEM tenant, reserved hostnames) ·
`src/modules/node-terminal/` (admin node terminal).
