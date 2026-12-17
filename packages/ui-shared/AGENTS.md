# packages/ui-shared — code both panels share

Source files used by both `frontend/admin-panel` and `frontend/tenant-panel`: the theme
(`src/theme.css`), the tooltip layer, charts and traffic widgets, `ErrorPanel`, the format and
phone-layout helpers, small `components/ui` pieces, and the account pieces both panels show
(password, passkeys, TOTP, step-up, sign-in status, TLS and certificate hooks). It replaces
keeping two copies in sync.

## How the panels use it
- **As source, through an alias.** Import `@insula/ui-shared/<path under src>`, e.g.
  `@insula/ui-shared/lib/format-timestamp`. Each panel's `vite.config.ts`, `vitest.config.ts`
  and `tsconfig.json` map it to this checkout's `src/`. It is not an npm workspace, has no build
  step and no `dist/`, so nothing goes stale in a worktree.
- **Theme:** each panel's `src/index.css` imports `src/theme.css` right after Tailwind and lists
  this folder as an `@source`, so classes used only here are generated.
- **Docker:** each panel's Dockerfile copies this folder before `vite build`. CI: both panel
  workflows and both `build-deploy` image filters trigger on `packages/ui-shared/**`.
- **`package.json` is `"type": "module"`** like the panels'. Without it the bundler treats these
  files as non-Node ESM and the CommonJS interop in the built bundles changes.

## Rules
- Only code that is the same for both panels lives here. If one panel needs different
  behaviour, add a prop or parameter; don't fork the file back into a panel.
- **Never import a panel from here,** with one exception: the API client. `@/…` resolves to
  whichever panel is building; use relative imports inside this folder.
- **The API, through `@insula/panel-api`.** Each panel maps that alias (in the same three
  config files) to its own `src/lib/api-client.ts`, so shared code calls the API with the
  building panel's tokens, refresh and session handling. Use only what both clients export with
  the same signature: `apiFetch`, `ApiError`, `API_BASE`, `attemptRefresh`, `isWafBlock`. A test
  here mocks `@insula/panel-api`; a panel test that mocks `@/lib/api-client` mocks it for
  shared code too, because both name the same file.
- **What differs per panel is a parameter,** like `useAuthStatus(panel)`, `usePasskey(panel)` or
  `ApiUnavailable`'s `panelLabel`. Code that needs a panel's own hooks (`use-auth`, its search
  registry, its tabbed pages) stays in the panels until that dependency is a parameter too.
- Tests, typecheck and lint for this folder run with the **admin panel's**:
  `npm run test|typecheck|lint -w @insula/admin-panel`. The tenant panel typechecks what it
  imports.
- Moving a file here: `git mv` the admin copy to the same path under `src/`, delete the tenant
  copy, and change every import to `@insula/ui-shared/<path>` (`vi.mock` paths too).
