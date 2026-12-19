# Catalog Verification Harness

Drives the platform admin API in the same way a customer would, deploys
each catalog entry into an ephemeral client namespace, asserts the per-type
readiness contract, and tears down. Real flow, real assertions — no mocks,
no endpoint-200 checks.

## Quick start

It runs against an installed cluster: point it at DEV or the lab, never at
production, since it creates and deletes tenants.

```bash
# Against the lab DEV cluster (target, login and CA set for you)
scripts/vm-integration-tests/lab.sh itest dev scripts/integration-catalog-local.sh --tier=small

# Against another cluster: ADMIN_HOST, ADMIN_EMAIL, ADMIN_PASSWORD and KUBECTL
# from the environment or the integration profile (scripts/integration.env.example)
./scripts/integration-catalog-local.sh --tier=small

# Or one entry at a time during debugging
./scripts/integration-catalog-local.sh --entries=nginx-php

# Or every entry in tier order — small → medium → large
./scripts/integration-catalog-local.sh
```

The tier lists include entries from the opt-in community catalog
(`insulahq/application-catalog-community`); on a cluster that has not added it,
those entries are reported as skipped. So is coturn while the cluster does not
allow custom host ports on its nodes (System Settings).

Each deployment gets a test value for every required parameter that has no
default, the ones the deploy form makes a customer fill in (an admin email, a
password, the site's domain): `lib/test-configuration.py`. An entry passes when
its readiness probe passes and every Job it runs (an install Job such as
wordpress's wp-install) has completed; the readiness waits leave Job pods out,
as those never become Ready.

Failure evidence lands at `/tmp/catalog-test-evidence/<entry>/` and the
markdown summary at `/tmp/catalog-test-report.md`.

## Files

| Path | Purpose |
|---|---|
| `scripts/integration-catalog-local.sh` | Entry point — argument parser, login, per-entry test loop, report writer |
| `scripts/catalog-tests/readiness.json` | Per-type defaults + per-entry overrides for readiness probes |
| `scripts/catalog-tests/fixtures/tier-filter.json` | Resource-aware tier classification (small / medium / large) |
| `scripts/catalog-tests/lib/api.sh` | Login + `api()` + `wait_for()` + `kctl()` |
| `scripts/catalog-tests/lib/probe.sh` | The five probe kinds — pod_ready_only, http_ingress, db_protocol, service_protocol, stun_probe — and the Job check |
| `scripts/catalog-tests/lib/test-configuration.py` | The deployment body, with a test value for each required parameter that has no default |
| `scripts/catalog-tests/lib/cleanup.sh` | Tenant teardown + failure-evidence capture |

## Readiness contract

Each entry has a probe `kind` from `readiness.json`. Defaults are keyed by
`catalog_entry.type`; per-entry overrides land in `overrides.<code>`.

| Kind | What it asserts |
|---|---|
| `pod_ready_only` | All pods matching `app.kubernetes.io/instance=<deplname>` reach `Ready`. Used for runtimes (no app deployed; HTTP would 404) |
| `http_ingress` | HTTP GET from the platform-api pod to the app's Service (the tenant network policy admits platform-api), response code in `[expect_code_min, expect_code_max]`. Used for applications + static |
| `db_protocol` | Engine-specific ping via `kubectl exec` — `mariadb-admin ping`, `pg_isready`, `mongosh ping` |
| `service_protocol` | `redis-cli PING`, memcached `version` |
| `stun_probe` | Inline Python sends a STUN binding request to coturn's host port and checks the response message type is `0x0101` (success) |

## Adding an entry

1. Add the entry's code to the appropriate tier in `fixtures/tier-filter.json`
2. If the type-default readiness rule fits, you're done. Otherwise add an
   `overrides.<code>` block in `readiness.json` with the right `path` /
   `expect_code_min` / `kind`.

## Argument reference

```
--tier=small|medium|large    Run one tier (default: all tiers in order)
--entries=foo,bar,baz        Run an explicit comma-separated list
--keep                       Skip cleanup on failure (for triage)
--help                       Print usage
```

Environment (or the integration profile):

```
ADMIN_HOST           the admin URL, e.g. https://admin.<apex> (required)
ADMIN_EMAIL          a super_admin login (required)
ADMIN_PASSWORD       its password (required)
KUBECTL              default kubectl; scripts/lib/kubectl-remote.sh reaches a cluster over SSH
EVIDENCE_DIR         default /tmp/catalog-test-evidence
REPORT_FILE          default /tmp/catalog-test-report.md
```

## What's intentionally NOT covered

- Multi-node HA / drain / failover — staging cluster only
- Production clusters — it creates and deletes tenants; use DEV or the lab
- Backup/restore lifecycle of the deployed apps — `integration-pvc.sh` covers it
- Application-specific deep functional testing — readiness stops at "front
  page reachable, response not from the ingress default backend"
