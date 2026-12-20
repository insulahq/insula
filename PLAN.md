# Plan

The working checklist for Insula. Tick a step (`- [x]`) as soon as it is done and add new steps as
they come up. The detail behind each roadmap item (R-number) is in
[docs/roadmap/ROADMAP.md](docs/roadmap/ROADMAP.md); what shipped is in [CHANGELOG.md](CHANGELOG.md).

## Release 2026.12.10

- [x] The standby mail copy keeps copying files that only their owner may read
- [x] The standby copier reports why a pass failed (alert, Standby copies card, standby rows)
- [x] Multi-container catalog apps deploy on CPU shares
- [x] `platform-ops cluster gc-namespaces` works on a node and spares live tenants
- [x] frp 0.72.1 for private workers
- [x] rc.1 verified on lab staging
- [x] Stable 2026.12.10 cut and signed; lab staging upgraded to it
- [ ] Production upgraded to 2026.12.10 (the operator's move)

## Release 2026.12.11: component updates

- [ ] alpine-k8s 1.36.8 and yq 4.55.1 (soak ends 2026-12-20)
- [ ] Longhorn 1.13.1 and Bulwark 1.23.0 (soak ends 2026-12-22)
- [ ] k3s 1.36.8 (soak ends 2026-12-23)
- [ ] Traefik chart 43.3.1, CNPG chart 0.30.0 and cert-manager 1.22.0 (soak ends 2026-12-24)
- [ ] Cut rc.1 and verify it on lab staging
- [ ] Cut the stable release

## Open decisions

- [ ] Should the API refuse a deployment that lacks a required catalog parameter?
- [ ] Should the Standby copies card warn while passes fail but the copy is still fresh?

## Small fixes

- [ ] Mail health details: fix the heading order the accessibility check reports

## Tenant database backups

- [ ] Phase 4: a restic snapshot per database, taken by a Job
- [ ] Phase 5: restore modes per database

## Roadmap

- [ ] R44 one upgrade procedure: P2 UX, P3 auto-update and parity, P4 the Kubernetes step
- [ ] R49 release source: image digests and a registry mirror (P3)
- [ ] R49 release source: acceptance run with GitHub blocked (P4)
- [ ] R25 §4: a key check for cross-cluster migration import
- [ ] R23b ADR-055 leftovers
- [ ] R29b schema-validate the remaining API routes
- [ ] R34 decide the config-reload mechanism (ADR and CI guard)
- [ ] R39 HA and upgrade runbooks install k3s through `bootstrap.sh`
- [ ] R42 remove Roundcube
- [ ] R24 PROXY protocol behind SNAT cloud load balancers
- [ ] R50 post-quantum keys for the Tier-1 secrets bundle
- [ ] R31 a CrowdSec agent identity per node
- [ ] R30 CrowdSec scenario buckets across nodes (needs R31)
- [ ] R41 failover and restore guards
- [ ] R16 residual: DNS automation (§3e) and live per-worker tunnel subdomains
- [ ] R33 residual: audit the other ConfigMap-driven Deployments
- [ ] R12 service-to-service mTLS
- [ ] R27 dual-stack tenant Services
- [ ] R7 IP warm-up, pools and per-domain relay
- [ ] R8 notification channels: Slack, webhook, SMS
- [ ] R9 staff-role email access
