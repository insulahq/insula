# tenant-lifecycle — hook registry (ADR-033)

Every state transition (`active`/`suspended`/`archived`/`restored`/`deleted`) dispatches a
topo-sorted set of `LifecycleHook`s, persists each run to `tenant_lifecycle_hook_runs`, and a
2-min scheduler retries failed `retry`-status hooks with backoff.

- *Add a hook:* create `hooks/<name>.ts` + a `register*Hook()` with a module-local `_registered`
  guard, wire it into `hooks/index.ts:registerAllLifecycleHooks()`.
- *Add a transition kind:* edit `Transition` in `registry/types.ts`, extend the migration enum,
  add an `applyXxx()` in `cascades.ts`.
- Kill-switch for fallback-less hooks: `LIFECYCLE_HOOK_<NAME>=disable` (outages only).
