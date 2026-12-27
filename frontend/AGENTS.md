# frontend/ — admin-panel and tenant-panel

`A/` = `admin-panel/src/`, `T/` = `tenant-panel/src/`. React 19 + Vite + Tailwind v4 (CSS-first,
no `tailwind.config`). **No shadcn/ui** (no `components.json`, Radix or `cn()`) and **no form
library**: components are hand-written Tailwind + `clsx`. Alias `@` → `./src`. `S/` =
`packages/ui-shared/src/` (both panels; import `@insula/ui-shared/<path>`).

## Rules
- Every UI element needs a `dark:` variant — raw Tailwind grays in pairs
  (`text-gray-900 dark:text-gray-100`); there are no semantic color tokens. The muted pair is
  `text-gray-500 dark:text-gray-400`, one step stronger on a grey badge
  (`text-gray-600 dark:text-gray-300`): anything lighter is below 4.5:1, and
  `node scripts/audit-muted-text.cjs --check` (in CI) refuses it; `--fix` corrects it.
- Every operator-facing failure renders an `OperatorError` via `<ErrorPanel>`
  (`S/components/ErrorPanel.tsx`, fed by `S/lib/extract-operator-error.ts`).
- Env-var edit UX must match the resource-edit pattern (spinner, modal close, pending state).
- Edit **`nginx.conf.template`**, not `nginx.conf` — the entrypoint `envsubst`s the template and
  overwrites `default.conf` at startup. Runtime config comes from `public/config.js`
  (`lib/runtime-config.ts`), never build-time `VITE_` vars.
- API types come from `@insula/api-contracts` only; `types/api.ts` is a thin re-export
  (`packages/api-contracts/AGENTS.md`).
- `apiFetch<T>` must fit what the route returns: `node scripts/audit-response-drift.cjs --check`
  (in CI) fails on a new mismatch, and on an answer type declared in a panel: that goes into
  `packages/api-contracts`.
- Code both panels need goes in `S/` (`packages/ui-shared/AGENTS.md`); what is still in both
  panels is a copy — change both.

## Components
`A/components/ui/`; (S) = in `S/components/ui/`:
- `ActionsMenu` — title-bar "Actions" dropdown; every non-primary page action goes here.
- `BulkActionBar` (+`SelectCheckbox`) — bottom bar while list rows are selected.
- `ConfirmToken` (S) — the string to re-type for a destructive confirm.
- `Disclosure` — collapsible sub-section in a card, collapsed by default.
- `GlobalTooltips` (S) — styles every `title=`; mounted once in `main.tsx`.
- `LocalTime` (S) — absolute instant in the viewer's zone, UTC on hover.
- `PaginationBar` — server cursor lists: prev/next + page size.
- `PhoneSortBar` (S) — sort buttons when a table stacks as cards on a phone.
- `ResourceBar` — used/total bar with severity colours.
- `SearchablePicker` / `SearchableTenantSelect` — type-to-filter picker / server-searched tenant.
- `SortableHeader` (S) — keyboard-sortable `<th>`; use on every sortable column.
- `StatCard` — dashboard metric tile, grey when unreadable.
- `StatusBadge` — status enum → coloured pill.
- `TablePager` / `TableSearch` — paging and search for browser-side tables (`useTableView`).
- `TimeCell` (S) — relative age with exact time on hover (backup/snapshot tables).
- `UserLabel` — an actor as a person, not a UUID.

Tenant-only `T/components/ui/`: `Tooltip` (info-icon help hint).

Also: `components/layout/`, `S/components/ErrorPanel.tsx`, `A/components/DeleteConfirmDialog.tsx`,
`A/components/nodes/NodeName.tsx`, `T/components/LifecycleGate.tsx`, and `packages/ui-restore-cart`
(restore-cart UI, consumed from its `dist`).

## Theme
Tokens in `S/theme.css` `@theme` (brand-50…950, accent-500/600/700, Inter), imported by each
panel's `index.css`. Dark mode is class-based (`@custom-variant dark`): `useDarkMode`
(`S/hooks/use-dark-mode.ts`) sets `.dark` on `<html>` from `localStorage.theme` =
light|dark|system; `DarkModeToggle` in the Header cycles it. Phone tables stack as cards via
`table[data-stack]` with `data-label` / `data-primary` cells.

## Page patterns
- **Shell:** `layout/Layout.tsx` (Sidebar + Header + banners + `<Outlet/>`). Nav: `navItems` in
  `A/components/layout/Sidebar.tsx`; flat array in `T/components/layout/Sidebar.tsx`.
- **List:** server cursor lists use `useCursorPagination` + `PaginationBar` + `SortableHeader`
  (+ `useSelection`, `BulkActionBar`), e.g. `A/pages/tenants/TenantsListTab.tsx`; small lists use
  `useTableView` + `TablePager` + `TableSearch`.
- **Detail:** path tabs (`tenants/:id/:tab?`) declared in `routes/tabbed-pages.ts`, rendered by
  `routes/TabRoute.tsx`; page actions in `ActionsMenu` (`A/pages/TenantDetail.tsx`).
- **Form:** `useState` per field, `<form onSubmit>`, a mutation hook; modals are hand-rolled
  `fixed inset-0 z-50` overlays with `role="dialog"` (`A/components/CreateTenantModal.tsx`).
  Their title is an `<h2>`, sections `<h3>` (lint: `insula/dialog-heading`).
- **States:** loading = `Loader2` `animate-spin` (dashboards: skeletons); error = `ErrorPanel`;
  API down = `ApiUnavailable`; crash = `ErrorBoundary`; empty = inline text.

## Data
- `apiFetch<T>(path, init)` in `lib/api-client.ts`: Bearer from `localStorage.auth_token`,
  single-flight refresh on 401, throws `ApiError(status, code, msg, details)`. Code in `S/` imports
  it as `@insula/panel-api`, which each panel maps to its own client.
- One hook file per domain, `hooks/use-<domain>.ts`; query keys inline, no factory: resource
  first, then scope/params — `['tenants', params]`, `['tenants', id]`, `['domains', tenantId]`
  (tenant keys put `tenantId` second), `['mail', 'health']`. Shared keys are exported consts
  (`TASK_CENTER_QUERY_KEY`). Mutations invalidate by prefix (`{ queryKey: ['tenants'] }`).
- QueryClient in `App.tsx`: `retry: 1`, `staleTime: 30_000`, no refetch on focus; a global
  `MutationCache.onSuccess` refreshes the task center.
- Zustand: `hooks/use-auth.ts` (session; localStorage `auth_token`, `auth_refresh_token`,
  `auth_user`) and `A/stores/terminal-sessions.ts` (node terminals). Keep other state in React Query.

## Routing and icons
react-router 7 `BrowserRouter` with `<Routes>` in `App.tsx`. Every page is `React.lazy` in
`<Suspense fallback={<RouteFallback/>}>` — this also keeps password inputs out of the entry chunk
(`scripts/ci-no-password-fields-in-entry-chunk.sh`). Guards: `ProtectedRoute` (+ `allowedRoles`
per admin route). Icons: `lucide-react` named imports, sized with `size={n}`.

## Adding a component
No shadcn CLI. Write it in `components/ui/` (in `S/` if both panels need it) with Tailwind +
`clsx` and `dark:` pairs, one default or named export, a test in `src/__tests__/`. Tests: Vitest +
jsdom, each file builds its own `createWrapper()` (QueryClient + MemoryRouter) and
`vi.mock('@/lib/api-client')`.

## Commands
`npm run dev` (admin :5173, tenant :5174; `/api` → `localhost:3000`) · `npm run typecheck | lint |
test | build` (build `packages/api-contracts` and `packages/ui-restore-cart` first). UI review:
`.claude/ui-review.md`.
