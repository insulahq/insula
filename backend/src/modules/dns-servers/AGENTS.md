# dns-servers — DNS provider groups (ADR-022)

Domains bind to a provider **group**; a group holds servers with `role` (`primary`/`secondary`)
and `ns_hostnames`. Record CRUD syncs to the group's primary; zone creation goes to all members.
Self-hosted (PowerDNS/BIND) and cloud (Cloudflare/Route53) both fit the abstraction. Keep DNS
behind this abstraction so swapping providers is config-only (no vendor lock-in).
