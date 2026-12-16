# ingress-routes — direct A/AAAA routing

Every route — apex, subdomain, **and wildcard** — resolves with **`A`/`AAAA` records pointing
straight at the ingress IP(s)**, one record per ingress-capable address and family:
```
blog.example.test → A/AAAA → <ingress IP(s)>
*.sites.example.test → A/AAAA (wildcard) → <ingress IP(s)>
```
- Don't add a per-route CNAME hop (a synthetic `<slug>.<ingress_base_domain>` name in a shared
  zone): operators find those names opaque, and every route uses the default ingress node, so
  the hop buys nothing.
- **Trade-off:** when the ingress addresses change, the owned records must be rewritten — one
  **`refreshRouteDnsForDomain`** (admin/tenant "Refresh route DNS", `POST …/refresh-route-dns`)
  per primary-mode domain. `createRoute` + `autoProvisionRouteDns` share
  `provisionIngressAddressRecords`, so create/refresh stay symmetric.
- Managed and manual DNS records both default to **TTL 3600** (`provisionManagedRecord` for
  managed ones).
- **`ingress_routes` is the single source of truth** for all Ingress rules — the reconciler builds
  K8s Ingress from it, not from `domains.workloadId`. (`ingress_routes.ingress_cname` is
  display-only; it does not drive DNS.)
- Platform settings: `ingress_default_ipv4/ipv6` (the ingress addresses); `ingress_base_domain`
  is the platform's own apex for admin, mail and the other platform hosts — tenant routes never
  point at it.
