# system-tenant — SYSTEM tenant and reserved hostnames (ADR-040)

A single `tenants.is_system=TRUE` row (partial unique index enforces "at most one") is
self-healed on every bootstrap/startup by `bootstrap.ts`. It owns the apex domain row and the
`_system@<apex>` mailbox admin, and **cannot be suspended/archived/deleted** (service guards + an
`order:1, blocking:abort` lifecycle hook + SQL filters). Reserved platform subdomains are refused
at domain/DNS-record creation with HTTP 409 `RESERVED_PLATFORM_HOSTNAME` (5s TTL cache; CI guard
`scripts/ci-system-tenant-check.sh`).
