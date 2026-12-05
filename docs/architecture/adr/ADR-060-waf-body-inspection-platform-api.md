# ADR-060: WAF body inspection does not apply to the platform API

**Status:** Amended (2026-09-09) — the analysis stands; the WAF-configuration
implementation was tried, measured, and **rejected**. The accepted remedy is a
transport pattern, not a rule change. See *Decision* and *What was tried*.

The OWASP CRS ruleset inspects request and response bodies on the admin and
tenant panel hosts. This ADR stops it doing that for `/api/v1/**` on those
hosts, and keeps every other rule. URL, method, header and query-string
inspection are unchanged, on the API and everywhere else.

## Context

The WAF exists to protect **tenant websites** from the internet. It was
attached to the panel hosts as well, which put the platform's own management
API behind a ruleset written for untrusted input.

The API is the opposite of untrusted input by design. Its job is to transport
content that is indistinguishable from an attack:

| Feature | What travels in the body | Rules it matches |
|---|---|---|
| SQL Manager import | a database dump | 942xxx (SQLi) |
| File Manager read/write | arbitrary file bytes | 953120 outbound, 930xxx, 933xxx |
| Compose editor | shell commands in YAML | 932xxx (RCE) |
| Env-var editor | `.env` contents | 930xxx |
| Cron editor | shell command lines | 932xxx |
| WAF exclusion editor | an attack pattern, literally | whichever family it describes |
| Node terminal | shell commands | 932xxx |

This is not a tuning gap that better rules would close. Every one of those is a
*correct* match on content the caller is entitled to send, so the false-positive
rate is a property of the design, not of the configuration.

The evidence for that is the carve-out list itself. Three already exist, each
added after an incident:

- `/files/upload-raw` — every raw upload failed (920420 rejects
  `application/octet-stream`).
- `/admin/security/waf-rule-exclusions` — an operator could not whitelist a
  false positive, because submitting the exclusion tripped the rule it
  described. The safety valve was behind the thing it disarms.
- `/files/(read|write|download)` — 953120 fires on the *response* when a tenant
  saves a PHP file (2026-09-09; ADR-060's immediate trigger).

Each was found in production, by a user hitting it. The next content-bearing
feature is the next incident, and the list has no natural end.

### What the rules actually inspect

Read off the live CRS 4.28 rule files in the running `modsec-crs` image, not
inferred:

| Rule | Catches | Target |
|---|---|---|
| `930130` | the `.env` sweeps — 232 hits/30d | `REQUEST_FILENAME` |
| `920440` | restricted extensions | `REQUEST_BASENAME` |
| `911100` | method abuse | `REQUEST_METHOD` |
| `920420` | disallowed content-type | `REQUEST_HEADERS:Content-Type` |
| `942190` `942350` | **our false positives** | `ARGS`, `REQUEST_COOKIES`, `XML` |
| `933120` | **our false positive** | `ARGS`, `REQUEST_COOKIES`, `XML` |
| `953120` | **our false positive** | `RESPONSE_BODY` |

The split is clean and it is the whole basis of this decision: **everything
that catches a real attack reads the URL, method or headers. Everything that
false-positives reads a body.** Nothing in the first group is affected here.

### Traffic

30 days of `waf_logs` on production: **558 events, 18 under `/api/v1/`.** Of
those 18, **16 came from the operator's own address** — legitimate work
misclassified. Two were genuine: `GET /api/v1/.env`, a scanner appending a
known filename to a path prefix, caught by `930130` on `REQUEST_FILENAME`.

That request is still blocked after this change. It was never a body match.

Traffic counts are a weak argument on their own — attackers change targets, and
"nobody probes the API today" does not mean nobody will. The decision therefore
does **not** rest on it. It rests on the rule-target split above, which holds
regardless of what attackers do next: a future scanner probing `/api/v1/…` is
caught on the URL, exactly as today's is.

## Decision

**Do not attempt this with WAF configuration.** There is no mechanism in
ModSecurity v3 that exempts request bodies for a path prefix without either
disabling most of the ruleset or enumerating individual fields forever.

Instead, **content-bearing endpoints carry their payload as
`application/octet-stream`**, which ModSecurity never parses into `ARGS`. The
payload is then structurally invisible to the body rules while every other rule
keeps working, with no per-field maintenance.

This is already the platform's pattern and it is proven in production:

- `/files/upload-raw` (rule `9000105`) — the body IS the file.
- SQL Manager import — moved to `upload-raw` + `import-from-file`; verified
  end to end on DEV with the WAF in the request path, rows confirmed in MariaDB.

The cost per endpoint is one `ctl:ruleRemoveById=920420` (CRS rejects
`application/octet-stream` by default), which is a single fixed rule rather than
an open-ended list that grows with every new field.

## What was tried, and measured

All four were run against the real `modsec-crs` image with its real entrypoint,
sending live requests through it. `200` = passed, `403` = blocked.

| Mechanism | SQL in JSON body | `930130` URL rule | query-string SQLi | Verdict |
|---|---|---|---|---|
| `ctl:requestBodyAccess=Off` | passes | **404 — broken** | **401 — broken** | **rejected** |
| `ctl:responseBodyAccess=Off` | — | — | — | **does not exist in v3** |
| `ruleRemoveTargetByTag=…;REQUEST_BODY,ARGS_POST` | **403 — no effect** | 403 ✓ | 403 ✓ | insufficient |
| + `ctl:requestBodyProcessor=URLENCODED` | **403 — no effect** | 403 ✓ | 403 ✓ | insufficient |

**Why `requestBodyAccess=Off` is disqualified.** It does not disable body
parsing — it skips **the whole of phase 2**, where roughly 80% of CRS rules
live. The CRS project documents this as a complete-bypass footgun
("Disabling Request Body Access in ModSecurity 3 Leads to Complete Bypass",
2021-03-02). Measured here: `/api/v1/.env` stopped being blocked, and so did
SQL injection in a **query string**. It was shipped to DEV and reverted the same
hour.

Measured again with CRS 4.30.0 for the JMAP API call (`POST /jmap/` on the
Stalwart host, exclusion `9000118`), with the request-body flag set to off for
that request alone: SQL injection in a **cookie** and XSS in the **User-Agent**
both passed, and both are refused without it. That exclusion therefore drops the
body-parse refusal (`200002`) for the request instead.

**Why target-stripping is insufficient.** `REQUEST_BODY` and `ARGS_POST` do not
cover a JSON body: ModSecurity's JSON processor expands it into `ARGS:json.<field>`.
That is why the existing `9000104` names `ARGS:json.content` explicitly — a
per-field exclusion, which is exactly the open-ended list this ADR set out to
eliminate. Forcing `requestBodyProcessor=URLENCODED` does not change the result.

Everything else in this ADR — the rule-target split, the threat model, the
traffic analysis — is unaffected and remains the reasoning behind preferring
opaque transport over inspection exemptions.

### What is explicitly NOT exempted

- **Tenant websites.** Every exclusion in the file is chained behind
  `REQUEST_HEADERS:X-Forwarded-Host "@rx ^(admin|tenant|api)\.${DOMAIN}(:[0-9]+)?$"`,
  so a tenant
  app serving its own `/api/v1/` on its own domain keeps full coverage.

  **This was not true when the ADR was first written, and the original wording
  here asserted it anyway.** Seven of the twelve rules — `9000102`, `9000104`
  through `9000107`, `9000111` and `9000115` — matched on `REQUEST_URI` alone
  and therefore applied on *every* WAF'd host. Two rationales were given, and
  neither survived review:

  - *"no tenant workload serves this URI"* — an assumption about tenant content,
    not something the platform enforces;
  - *"avoiding the chain keeps a dangling `chain` from bleeding into the
    next-loaded file"* — real, but the fix is an action list (`"t:none"`) on the
    chain's final rule, which `9000112` already demonstrated in the same file.

  `9000111` additionally justified being unscoped with "the file-manager API is
  reached from both `admin.<apex>` and `tenant.<apex>`" — but the guard matches
  both. That rule never needed to be open to every other host.

  Measured before the fix (DEV, `tunnels.<apex>` — a WAF'd host that is *not* a
  panel host): the excluded path returned 405, i.e. it reached the upstream,
  while a non-excluded path on the same host returned 403. All twelve rules were
  converted 2026-09-09; every chain now carries an action list on its final
  rule, so none can bleed into the next-loaded file regardless of ordering.

  **The guard is anchored to the apex, not to a label.** It was originally
  `^(admin|tenant|api)\.` — a bare *first-label* match that fires on any apex.
  Measured against the real CRS image, driving `X-Forwarded-Host`, with
  `930120` (relaxed by `9000112`) as the probe:

  | `X-Forwarded-Host` | before anchoring |
  |---|---|
  | `shop.customer.example` | 403 — control, no exclusion |
  | `admin.<platform apex>` | 200 — correct |
  | `api.some-other-company.com` | **200 — inherited the exclusion** |

  So a tenant hosting `api.<their-company>.com` who enabled the WAF silently
  lost protections they had every reason to think were on — most
  consequentially `9000103`, which removes `931100` outright for `/api/v1/`.
  `${DOMAIN}` is the apex Flux substitutes at apply time; panel hosts are
  `admin.${DOMAIN}` / `tenant.${DOMAIN}` on every cluster (verified on dev,
  staging and production before the change). The optional `(:[0-9]+)?` is
  insurance: seven days of `waf_logs` show the header arriving without a port
  on all 500 requests, but a bare `$` would stop *every* exclusion matching if
  that ever changed, breaking ordinary tenant work with unexplained 403s.

  **Two residual limits, stated rather than implied.** The substituted apex is
  interpolated verbatim, so its dots are regex "any character" — a domain
  differing from the apex by a single character would still match, which
  requires registering that domain and pointing it at this cluster, and weakens
  only that attacker's own site. And a failed substitution is not detectable by
  the parse test: a literal `${DOMAIN}` still *parses*, it simply never matches,
  silently disabling every exclusion. Flux 2.9's strict envsubst fails the build
  on an undefined variable, and deploy verification asserts the running pods
  carry the real apex and zero `${DOMAIN}` occurrences.
- **Query-string arguments.** `ARGS` covers query *and* body args; turning off
  body access removes only the body half. `?id=1' OR 1=1--` against any API
  endpoint is still matched by the 942xxx family.
- **Non-API paths on the panel hosts.** The SPA, its assets and every other
  path keep full inspection.
- **The request-body size cap.** `waf-body-limit` stays attached everywhere the
  WAF is. It is a DoS control, not an inspection control: an unbounded POST
  OOM-killed Traefik in ~3s on a live cluster.
- **CrowdSec.** IP reputation and ban decisions run on every route, unchanged.

## Threat model

**What we give up:** body-payload detection for a request that has already
passed authentication. Mutating endpoints are Bearer-only with no cookie
fallback, so this requires a valid token — a compromised admin or tenant
session.

**Why that is acceptable:**

1. The API does not build SQL from request bodies. A sweep of
   `backend/src/modules/` finds **no string-concatenated SQL**; queries go
   through Drizzle, whose `sql` tagged template parameterises every
   interpolation. CRS's SQLi rules were never what stood between a body and the
   database.
2. Inputs are validated at the boundary. 78 of 105 route modules parse with Zod
   schemas from `@insula/api-contracts`, and `.strict()` on mutation schemas
   rejects unknown keys outright.
3. RBAC and tenant-scoping are enforced in the application, not the WAF.
4. **An authenticated admin can already do everything the body rules would
   "prevent"** — run arbitrary SQL through SQL Manager, write arbitrary files
   through File Manager, and execute shell commands through the node terminal.
   Those are the product. Blocking a SQL keyword in a JSON body while shipping a
   SQL console is not a security boundary; it is an inconsistency.
5. The identical bytes already reach the same volumes over SFTP, which has no
   WAF in front of it at all.

**What we keep:** every pre-authentication control. The WAF runs before auth, so
an unauthenticated attacker still meets the URL, method, header and query-string
rules, plus CrowdSec and the body cap, before the application sees anything.

## Consequences

- The carve-out list still grows, but only when a NEW transport endpoint is
  added — one `920420` exclusion each — rather than once per content type or
  per JSON field. `9000104` and `9000105` stay; they are that pattern.
- New content-bearing endpoints under `/api/v1/` need no WAF work. That is the
  point: the failure mode being removed is "feature ships, operator hits a 403
  in production, someone writes an exclusion".
- Outbound leak detection on API responses is gone. Accepted: it fired only on
  tenants' own files being returned to them.
- One shared modsec config serves all WAF'd traffic, so a scoping error reaches
  tenant sites. Mitigated by the host chain and by the test matrix below, which
  asserts a tenant host keeps coverage.
- Endpoints that still embed content in a JSON field keep tripping the WAF
  until they move to opaque transport. That is now a known, bounded backlog
  rather than an open-ended rule-tuning exercise.

## Verification

Asserted on DEV before and after, driving the real ingress with modsec-crs in
the path (`scripts/integration-waf-api-scope.sh`):

| Probe | Expected |
|---|---|
| SQL dump in a JSON body | passes (was 403) |
| PHP file save via File Manager | no 953120 row |
| `GET /api/v1/.env` | **still blocked** |
| `?id=1' OR 1=1--` on an API path | **still blocked** |
| Disallowed method on an API path | **still blocked** |
| `/api/v1/…` on a TENANT host | **still fully inspected** |
| non-API path on a panel host | **still fully inspected** |

**How to parse-test a rule change — and how NOT to.**

`nginx -t` in an ad-hoc pod is worthless here. Overriding the container
`command` (e.g. `sleep`) skips `/docker-entrypoint.sh`, so the nginx config that
loads the rules is never generated and `nginx -t` returns "syntax is ok" without
having read them. That harness returns rc=0 on a file that provably crashes the
real container — it has no power to fail, and it passed both the missing-action
bug and the `ctl:responseBodyAccess` bug straight through to a merge.

The check that works: run the **real image with its real command**, mounting the
candidate rules over
`/etc/modsecurity.d/owasp-crs/rules/REQUEST-900-EXCLUSION-RULES-BEFORE-CRS.conf`,
and assert the container reaches Ready. Always control-test it by feeding the
known-broken file and confirming it FAILS; a parse check that has never failed
has not been shown to work.

Two failure modes it catches, both hit while writing this ADR:
- a chained `SecRule` with no action list at end-of-file bleeds into the next
  rule file — nginx refuses to start, 502 for every WAF request;
- an unsupported `ctl:` action makes the whole file unparseable.

## Amendment (2026-11-11): the SQL Manager's statements, and response bodies

**Raw transport for SQL (`9000121`).** `POST …/deployments/<id>/query` and
`POST …/sqlite/query` carry the SQL a tenant runs against their own database
through the panel's SQL Manager. As `application/json` the 942 family scored
ordinary statements: production recorded 942100 on three tenant-panel queries in
one afternoon, and on DEV `SELECT … FROM … WHERE …` and two statements joined by
`;` were refused while a plain `UPDATE … WHERE` passed. The two routes now use
this ADR's transport pattern: the panel labels the same JSON
`application/octet-stream`, the API parses it with `registerRawBodyParser` on
those two routes only, and `9000121` allows the content type there with the
same removals as `9000115`. Every other DB-manager route keeps the full rule
set (`sql-manager-waf-scope.test.ts` asserts the scope from the rule's own
pattern). The statement runs with the tenant's own credentials in the tenant's
own database pod, after authentication and the tenant check; the WAF never
stood between a tenant and their data, it only broke the panel's way in.

**Response bodies are not inspected (`MODSEC_RESP_BODY_ACCESS=off`).** The
plugin sends the request to the sidecar and acts on the verdict's status; the
app's real response never reaches ModSecurity. The response the sidecar
inspects is the stub's (`traefik/whoami`), which echoes the request, body
included, so the 95x "leakage" rules re-scored request bodies, where none of
the request-side exclusions apply. Production, 30 days: all 19 outbound
(959100) events were that — 17 webmail messages mentioning PHP, two `.php`
saves in the file editor. Replayed against the pinned image, they did not
change the verdict (the stub's 200 has gone out before the outbound score is
added), but they were recorded as `critical` events for the user's own IP,
which the auto-ban counts. Turning response-body access off removes no
protection: no real response was ever inspected.

## Amendment: files over 128 KiB, and files written by agents

**The file editor's save over 128 KiB (`9000104`).** A JSON body over
`SecRequestBodyNoFilesLimit` (128 KiB) is one the parser gives up on, and
`200002` refused it with a bare 400. The editor's save is JSON, so it could not
save a file over 128 KiB while the file manager takes 10 MB (measured on DEV:
126 KiB saved, 140 KiB refused). `9000104` now also removes `200002` on that
route, as `9000118` does for a JMAP call. Such a body is not parsed into ARGS,
so its arguments go uninspected; the URI, headers and query string keep
coverage, and the waf-body-limit middleware still caps the request.

**Agents writing files (`9000122`).** An agent's tool call reaches
`POST /api/v1/mcp` as JSON-RPC, one URI for every tool, so `9000104` never
applied: writing HTML with a script, PHP or SQL was a bare 403, and a call over
128 KiB a bare 400. Raw transport is not an option, since the MCP client owns
the content type. `9000122` removes the CRS targets for the one argument name
that carries a file's bytes (`json.params.arguments.body.content`: every tool
takes its route's body as `body`) and `200002`, on that path of the panel
hosts only. It is the per-field pattern of `9000104`, for the same operation.
