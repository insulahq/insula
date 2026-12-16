# packages/ui-shared — code both panels share

Source files used by both `frontend/admin-panel` and `frontend/tenant-panel`: the theme
(`src/theme.css`), the tooltip layer, charts and traffic widgets, `ErrorPanel`, the format and
phone-layout helpers, and small `components/ui` pieces. It replaces keeping two copies in sync.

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
- **Never import a panel from here.** `@/…` resolves to whichever panel is building; use
  relative imports inside this folder. Code that calls the API (each panel has its own
  `api-client`) stays in the panels.
- Tests, typecheck and lint for this folder run with the **admin panel's**:
  `npm run test|typecheck|lint -w @insula/admin-panel`. The tenant panel typechecks what it
  imports.
- Moving a file here: `git mv` the admin copy to the same path under `src/`, delete the tenant
  copy, and change every import to `@insula/ui-shared/<path>` (`vi.mock` paths too).
