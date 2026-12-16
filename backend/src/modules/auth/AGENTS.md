# auth — session cookies and the admin-UI gate (platform_ui_gate)

Sign-in and refresh set three HttpOnly, Secure cookies (`session.ts`): **`platform_session`**
(the access JWT; host-only, `SameSite=Lax`), **`platform_refresh`** (host-only, `SameSite=Strict`,
`Path=/api/v1/auth`) and, for admin-panel operators, **`platform_ui_gate`** — a gate-only token
(`use: 'admin_ui_gate'`) that every API verifier refuses (`assertAccessToken`). Only the gate
cookie may span subdomains: `SESSION_COOKIE_DOMAIN=.<apex>` (set in every overlay, because the
Stalwart web admin lives on `stalwart.<apex>`) gives it `Domain=.<apex>; SameSite=Lax`. The
Traefik forwardAuth gate (`GET /auth/verify-admin-session`) reads the gate cookie, else the
session cookie, then the account's CURRENT role and status from the database, and admits per UI
(`admin-ui-gate.ts`): Longhorn `admin`+, Stalwart web admin `support`+, VMUI read-only for
`billing`/`support`.

- Mutating endpoints use `authenticate` (**Bearer-only, no cookie fallback** — CSRF-safe; don't
  add one). Only idempotent read gates use `authenticateSession`.
- Every Ingress exposing an admin-only UI MUST carry the `insula.host/admin-ui: "true"` label and
  exactly one auth-gate component — see `k8s/AGENTS.md` (guard `ci-admin-auth-check.sh`).
