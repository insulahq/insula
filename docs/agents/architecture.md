# Architecture context (beyond the root file)

**Read before:** designing a feature, or touching DNS, IdP/auth, VPN mesh, catalog, mail, HA,
firewall, node hardening or secrets. Code-level rules live in the nested `AGENTS.md` files.

## Deployment model
- **Single k3s cluster** on cloud VPS (no hybrid/home-server split). Scale by adding worker nodes.
- **Longhorn from day one** (replica=1 on single node) for a consistent StorageClass.
- **Runtime config injection:** frontends `envsubst` at container startup (not build-time `VITE_`
  vars) — build once, deploy anywhere.
- GitOps, branches and releases: `docs/agents/release-and-promote.md`.

## External dependencies (ADR-022 / ADR-025 / ADR-026)
These are **separate projects** — this platform only consumes their APIs, with configurable
endpoints in the admin panel. Do not add their deployment concerns here.
- **DNS:** PowerDNS REST API · **VPN mesh:** NetBird (or any WireGuard-style underlay) ·
  **IAM/Auth:** any external OIDC issuer.
- **Backbone** (`github.com/insulahq/backbone`) is the sister project that deploys those three
  — provider-agnostic Ansible over two geographically separated nodes: PowerDNS (native mode,
  read-write on both), NetBird management/signal/relay, and **Zitadel** as the central IAM,
  plus its own PostgreSQL HA / Traefik / Gatus / OpenZiti / restic layer. It is the reference
  deployment, **not a requirement** — keep every integration endpoint-configurable.
- **Dex is a TEST IdP, not the production answer.** `db/seed.ts` registers it only when
  `NODE_ENV !== 'production'`, it ships in the `development`/`dind`/`staging` overlays only,
  and CI guard `ci-no-dex-in-production.sh` fails a production overlay that includes it. Real
  deployments point at an external issuer (Zitadel via Backbone, Keycloak, Authentik, …). Do
  not write docs or code that treat Dex as the platform IdP.
- **Catalog:** one unified catalog model of mixed entry types fed by one or more catalog
  repositories. The default **Official Catalog** (`github.com/insulahq/application-catalog`) is
  seeded active and removable and ships **primitives only** — runtimes, databases, services,
  static. Self-contained **app stacks** (WordPress/Nextcloud/Gitea/…) live in the separate,
  **opt-in** `github.com/insulahq/application-catalog-community` repo (not seeded; admins add it
  under **Applications → Repositories**). Rationale: keep the default catalog lean, first-party,
  and hardenable — every Official image is one we build/control. Custom containers (ADR-036,
  bring-your-own image) are a separate, non-catalog path.

## No vendor lock-in
Configurable, never hardcoded. NetBird is **one** mesh-VPN option (the `--cluster-network-cidr`
pattern works for any underlay); no NetBird/Hetzner-specific code paths in services or manifests
beyond opt-in convenience flags. Keep DNS behind the provider-group abstraction so swapping
providers is config-only. The platform targets Kubernetes (k3s/vanilla) — that's the substrate,
not lock-in.

## Subsystems without a single code home
- **Security / firewall / node hardening** — `/settings/security-hardening` (super_admin),
  read-mostly. Driven by the `security-probe` DaemonSet (read-only host mounts, drops ALL caps).
  SSH lockdown via `bootstrap.sh --ssh-via-mesh <iface>` (opt-in). Runbook:
  `docs/operations/SECURITY_HARDENING.md`. CI guards `ci-firewall-check.sh`, `test-ssh-via-mesh.sh`.
- **Secrets lifecycle.** `bootstrap.sh` writes an age-encrypted Tier-1 bundle to
  `/var/lib/hosting-platform/bundles/`. `make secrets-fetch HOST=…`,
  `make secrets-restore BUNDLE=… KEY=…`. Emergency admin reset:
  `scripts/admin-password-reset.sh --email <addr> --random`. Full model:
  `docs/operations/SECRETS_LIFECYCLE.md`.
- **HA mode.** Postgres is CNPG-managed from first install (default `instances: 1`). Apply-HA
  scales CNPG 1↔3 + Longhorn 1↔3 replicas + stateless Deployments 2↔3 with topologySpread —
  single-button, reversible. `docs/architecture/HA_MODE.md`.
- **Cluster firewall.** Three modes — `cidr` (mesh/VLAN), `set` (HA, reconciled from kube-API by
  `firewall-reconciler`), `single`. All control-plane ports are scoped, never `0.0.0.0/0`;
  dual-stack. `docs/operations/CLUSTER_NETWORK.md`; CI guard `ci-firewall-check.sh`.
- **Mail.** Stalwart-based. Mail TLS via **Traefik → `stalwart-mail-acme` ClusterIP :80 →
  Stalwart http-acme** (not HAProxy). Don't change cert strategy or port-exposure mode without
  asking (golden rule 4). Webmail: Bulwark (JMAP-native) coexists with Roundcube;
  `platform_config.default_webmail_engine` selects the default. Feature-visibility flags
  `webmail_show_{contacts,calendar,files}` are **CSS-only** — DAV endpoints stay reachable for
  native clients. Webmail docs: `docs/features/BULWARK_WEBMAIL.md`.

## Key documentation
- Architecture: `docs/architecture/PLATFORM_ARCHITECTURE.md`
- Database schema: `docs/architecture/DATABASE_SCHEMA.md`
- API spec: `docs/architecture/MANAGEMENT_API_SPEC.md`
- Error handling / pagination: `docs/architecture/API_ERROR_HANDLING.md`,
  `docs/architecture/API_PAGINATION_STRATEGY.md`
- ADRs: `docs/architecture/adr/ARCHITECTURE_DECISION_RECORDS.md`
- Roadmap (open follow-ups): `docs/roadmap/ROADMAP.md`
- Operations runbooks: `docs/operations/` (tenant backup, secrets, cluster network, node
  terminal, security hardening, …)
