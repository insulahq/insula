# k8s/ — Kustomize manifests and Flux overlays

Applies to `k8s/` (`base/`, `overlays/{development,staging,production,dind}`, `components/`).
GitOps flow and releases: `docs/agents/release-and-promote.md`. Cluster safety:
`docs/agents/cluster-operations.md`.

- **Domain placeholders:** every overlay uses `${DOMAIN}`, resolved at apply time by Flux
  `postBuild.substituteFrom` (`ConfigMap/platform-cluster-config`) or `bootstrap.sh`. Never bake a
  literal apex into manifests — `scripts/ci-no-pinned-domains.sh` rejects it.
- Inline shell inside **Flux-rendered YAML** must escape `${VAR}` as `$${VAR}` —
  `postBuild.substituteFrom` silently eats unescaped ones.
- **Admin-only UIs:** every Ingress exposing one MUST be labelled `insula.host/admin-ui: "true"`
  **and** include exactly one auth-gate Kustomize component: `components/admin-auth-gate-cookie`
  (platform_session) or `components/admin-auth-gate-oauth2` (oauth2-proxy + Dex).
  `scripts/ci-admin-auth-check.sh` fails the build on an admin-ui Ingress with no gate. How the
  gate decides: `backend/src/modules/auth/AGENTS.md`.
- **Dex is a test IdP:** it ships in the `development`/`dind`/`staging` overlays only;
  `scripts/ci-no-dex-in-production.sh` fails a production overlay that includes it.
- Overlay structure guard: `scripts/ci-gitops-structure-check.sh`.
- Never `kubectl rollout restart` a Flux-managed workload — change git instead.
- **Changed config must restart its readers** (ADR-066): a ConfigMap from git goes through a
  `configMapGenerator` with the name hash; one written at runtime, or looked up by name, is named in
  the workload's `configmap.reloader.stakater.com/reload`. `scripts/ci-config-reload-check.py`
  fails on any other.
