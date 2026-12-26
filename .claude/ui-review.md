# UI review setup

For agents that screenshot and check changed screens (e.g. `ui-reviewer`). Frontend conventions:
`frontend/AGENTS.md`. Never use production for a review — no production credentials, ever.

## Where the panels run

| | admin-panel | tenant-panel |
|---|---|---|
| Dev server (`npm run dev -w @insula/<panel>`) | http://localhost:5173 | http://localhost:5174 |
| Lab DEV cluster | `https://admin.dev.<lab-apex>/` | `https://tenant.dev.<lab-apex>/` |

**Lab DEV** (the default backend) is a VM in the local lab (`docs/development/LOCAL_VM_LAB.md`)
that Flux keeps on the `development` branch. `<lab-apex>` is `LAB_APEX` in
`<main checkout>/scripts/vm-integration-tests/lab.env`. From a worktree, start and stop it with
`LAB_CONFIG` and `VMTEST_CONFIG` set to the main checkout's `lab.env` and `config.env` (both
git-ignored, so a fresh worktree has none; templates `lab.example.env`, `config.example.env`):

```bash
scripts/vm-integration-tests/lab.sh status        # what runs; another session may be using it
scripts/vm-integration-tests/lab.sh up svc && scripts/vm-integration-tests/lab.sh up dev
# … review …
scripts/vm-integration-tests/lab.sh down dev && scripts/vm-integration-tests/lab.sh down svc
```

Stop the lab when you finish (check `status` and other sessions first). Its certificates come
from the lab CA: use `ignoreHTTPSErrors`, or trust `lab.sh ca-root`.

**Unpushed changes:** DEV only shows what is pushed to `development`. To see a worktree's own
frontend code, run its dev server and point `/api` at DEV's API. Vite proxies `/api` to
`localhost:3000`, so forward that port to DEV's `platform-api` Service (namespace `platform`):

```bash
# DEV node IP: lab.sh status; SSH with the lab's VM key (docs/development/LOCAL_VM_LAB.md)
ssh root@<DEV node> "k3s kubectl -n platform get svc platform-api -o jsonpath='{.spec.clusterIP}'"
ssh -f -N -L 3000:<that ClusterIP>:3000 root@<DEV node>
npm run dev -w @insula/admin-panel      # → http://localhost:5173 (tenant-panel: 5174)
```

Stop the dev server and the tunnel when done.

## Signing in

- **Admin panel:** the DEV admin is `admin@dev.<lab-apex>`; its password is `LAB_DEV_ADMIN_PASSWORD`
  in the lab's secret store: run the command that signs in through `LAB_SECRETS_RUN` (in `lab.env`),
  e.g. `runway secret run INSULA_LAB -- sh -c 'E2E_ADMIN_PASSWORD="$LAB_DEV_ADMIN_PASSWORD" npm run test:e2e:smoke'`.
  Without a store it is in `LAB_STATE_FILE` (0600). Never print the value. If it is
  missing or wrong, reset it with `scripts/admin-password-reset.sh --email <addr> --random` against
  DEV, and capture the output to a 0600 file rather than the transcript.
- **Tenant panel:** no tenant user is seeded. Open a tenant in the admin panel and use
  **Login as tenant**, or let the e2e helper `loginAsAdminTenant()` (`e2e/helpers.ts`) create and
  impersonate the `e2e-test` tenant.
- **Scripted:** `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD`, `BASE_URL`, `TENANT_URL` and `API_URL`
  point the Playwright suite at DEV. `npm run test:e2e:smoke` runs the `@smoke` subset.

## Key routes

Admin: `/` (dashboard) · `/tenants/list` · `/tenants/<id>/overview` · `/applications/catalog` ·
`/backups` · `/monitoring` · `/security/posture/overview` · `/cluster/nodes` · `/platform/updates` ·
`/email/domains`

Tenant: `/` (dashboard) · `/domains` · `/domains/<domainId>` · `/applications` · `/files` ·
`/email` · `/backups` · `/snapshots` · `/database-manager` · `/settings`

Tabbed pages take the tab as the last path segment; the tab lists are in
`frontend/admin-panel/src/routes/tabbed-pages.ts`.

## Dark mode

Class-based: `.dark` on `<html>`, driven by `localStorage.theme` = `light` | `dark` | `system`
(default `system`). In a script, set it before the page loads
(`page.addInitScript(() => localStorage.setItem('theme', 'dark'))`). By hand, use the toggle in
the header, which cycles light → dark → system. Review every changed screen in both themes, and at
phone width (390 px) as well as desktop.

## What to check

- Every element has a `dark:` pair; nothing is unreadable in either theme.
- Failures render through `ErrorPanel`, not raw text or an empty page.
- Page actions sit in the title-bar `ActionsMenu`; destructive confirms use `ConfirmToken`.
- At phone width, tables stack as cards and nothing overflows horizontally.
- Keyboard focus is visible; tooltips come from `title=` via `GlobalTooltips`.

## Known, acceptable deviations

- The login page is always light on a fresh load: the theme hook only runs inside the app shell.
- Empty states are plain inline text; there is no shared empty-state component.
- Loading states differ by page: most show a `Loader2` spinner, the dashboards show skeleton blocks.
- Lab DEV uses lab-CA certificates and test data; its mail and DNS reach only the lab.
