# packages/api-contracts — shared API contracts (CRITICAL)

All API input/output types are defined in **`@insula/api-contracts`** — the single source of truth.

```
src/  → one module per API area (auth.ts, tenants.ts, domains.ts, …);
        shared.ts (envelopes, PaginationParams); index.ts (re-exports)
```

1. ALL API types MUST live here. Backend validates with these Zod schemas; frontends use
   `z.infer<typeof schema>`.
2. **Never** define API types locally in backend `schema.ts` or frontend `types/api.ts` — those are
   thin re-exports only (guards: `scripts/ci-frontend-api-types-check.sh` for request bodies,
   `scripts/audit-response-drift.cjs --check` for answers). A panel reads an answer as
   `ApiEnvelope<X>` or `PaginatedResponse<X>`.
3. Rebuild with **`tsc --build --force`** after editing schemas — a plain `npm run build` honors a
   stale `tsbuildinfo` and emits **0 files**.
4. Frontends import `MAX_PAGE_LIMIT`; `apiFetch` sets `Content-Type: application/json` only when a
   body exists.

> *Why:* parallel agents kept producing incompatible types — shared contracts make those compile errors.

- **Zod is v4.** The issue object has no `received` field — the received value appears only inside
  the message text, so code that classifies "field absent" vs "field wrong" must read the input at
  the issue path, not match the message.
- Email-domain TLDs are alpha-only (Zod strictness) — keep test fixtures valid.
