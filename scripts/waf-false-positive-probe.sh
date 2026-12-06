#!/usr/bin/env bash
# waf-false-positive-probe.sh — assert the WAF does not block LEGITIMATE
# platform-API requests. Run against a live cluster after any deploy that
# touches CRS rules, the exclusion ConfigMap, or the ingress reconciler.
#
# WHY THIS EXISTS
# ---------------
# A WAF false positive is invisible from the inside. The request never reaches
# the platform API, so nothing is logged application-side, no error is raised,
# and — — the panel rendered nothing at all. The only signal
# was a tenant reporting that "moving certain files fails without error".
#
# Two rules had already been excluded for exactly this class (9000100 for
# ARGS_NAMES, 9000108 for 930120;ARGS) and a third was still firing. Nobody
# knew, because nothing checks.
#
# Each case below is a request a real operator or tenant makes, carrying a
# value that a CRS dictionary happens to contain. The assertion is narrow and
# robust: the response must NOT be 403-from-the-WAF. A 400/404/409 from the
# application is a PASS — it means the request arrived, which is the only thing
# under test. Auth, validation and business logic are other scripts' problem.
#
# Usage:
#   API_URL=https://admin.<apex> ADMIN_EMAIL=… ADMIN_PASSWORD=… \
#     ./scripts/waf-false-positive-probe.sh
#   # or, on a cluster node with /etc/insula/admin-credentials:
#   ./scripts/waf-false-positive-probe.sh
#
# Exit: 0 all legitimate requests reached the API · 1 at least one was blocked
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR

if [ -z "${ADMIN_EMAIL:-}" ] && [ -r /etc/insula/admin-credentials ]; then
  set -a; . /etc/insula/admin-credentials; set +a
fi
API="${API_URL:-${API:-}}"
if [ -z "$API" ]; then
  echo "waf-probe: set API_URL (e.g. https://admin.example.test)" >&2; exit 1
fi
: "${ADMIN_EMAIL:?waf-probe: ADMIN_EMAIL required}"
: "${ADMIN_PASSWORD:?waf-probe: ADMIN_PASSWORD required}"

TOKEN=$(curl -sk -m 30 -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' \
  -d "$(python3 -c 'import json,os;print(json.dumps({"email":os.environ["ADMIN_EMAIL"],"password":os.environ["ADMIN_PASSWORD"],"panel":"admin"}))')" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin).get("data",{}).get("token",""))' 2>/dev/null)
if [ "${#TOKEN}" -lt 50 ]; then
  echo "waf-probe: login failed against $API — cannot distinguish a WAF block from an auth failure" >&2
  exit 1
fi

TENANT="${PROBE_TENANT_ID:-}"
if [ -z "$TENANT" ] && command -v kubectl >/dev/null 2>&1; then
  TENANT=$(kubectl exec -i -n platform system-db-1 -c postgres -- \
    psql -U postgres -d platform -A -t -c \
    "select id from tenants where \"provisioningStatus\"::text='provisioned' limit 1" 2>/dev/null | tr -d '[:space:]')
fi
if [ -z "$TENANT" ]; then
  echo "waf-probe: no tenant id (set PROBE_TENANT_ID) — the tenant-scoped cases cannot run" >&2
  exit 1
fi

pass=0; fail=0

# A 403 whose body is not the platform's JSON envelope is the WAF: the request
# never reached Fastify. A 403 WITH an envelope is the application refusing,
# which is a legitimate answer and not what this probe is about. A 400 without
# the envelope is the WAF too: 200002 refusing a body the parser gave up on.
probe() { # label  method  path  json
  local label="$1" method="$2" path="$3" body="${4:-}" out code
  # NOTE: deliberately no `trap ... RETURN`. A RETURN trap set inside a
  # function is GLOBAL in bash (it is not scoped to the function unless
  # `functrace` is on), so it survives and re-fires on the return of any
  # later function — under `set -u` that aborted the run with
  # "out: unbound variable" the moment a wrapper like envprobe() was added.
  out=$(mktemp)
  # One retry on a hard curl failure (000). A transient reset would otherwise
  # fail the suite and read as a WAF regression; a genuinely dead endpoint
  # fails twice and is still reported.
  for _attempt in 1 2; do
    if [ -n "$body" ]; then
      # On stdin, not as an argument: one argument over 128 KiB fails to exec
      # ("Argument list too long"), and the oversized-body cases need more.
      code=$(printf '%s' "$body" | curl -sk -o "$out" -w '%{http_code}' -m 30 -X "$method" "$API$path" \
        -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @-)
    else
      code=$(curl -sk -o "$out" -w '%{http_code}' -m 30 -X "$method" "$API$path" \
        -H "Authorization: Bearer $TOKEN")
    fi
    [ "$code" = "000" ] || break
    sleep 2
  done
  if { [ "$code" = "403" ] || [ "$code" = "400" ]; } && ! grep -q '"error"' "$out" 2>/dev/null; then
    printf '  BLOCKED BY WAF  %s\n' "$label"; fail=$((fail+1))
  elif [ "$code" = "000" ] || [ -z "$code" ]; then
    # curl never got a response (timeout / connection reset). This is NOT
    # evidence the request reached the API — counting it as a pass is how a
    # broken endpoint reads as green.
    printf '  NO RESPONSE     %-44s (curl failed)\n' "$label"; fail=$((fail+1))
  else
    printf '  reached API     %-44s (%s)\n' "$label" "$code"; pass=$((pass+1))
  fi
  rm -f "$out"
}

# probe() with the body labelled application/octet-stream, as the panels send
# raw transport (ADR-060): the same JSON, never parsed into ARGS.
rawprobe() { # label  method  path  json
  local label="$1" method="$2" path="$3" body="$4" out code
  out=$(mktemp)
  for _attempt in 1 2; do
    code=$(printf '%s' "$body" | curl -sk -o "$out" -w '%{http_code}' -m 30 -X "$method" "$API$path" \
      -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/octet-stream' -H 'Expect:' --data-binary @-)
    [ "$code" = "000" ] || break
    sleep 2
  done
  if { [ "$code" = "403" ] || [ "$code" = "400" ]; } && ! grep -q '"error"' "$out" 2>/dev/null; then
    printf '  BLOCKED BY WAF  %s\n' "$label"; fail=$((fail+1))
  elif [ "$code" = "000" ] || [ -z "$code" ]; then
    printf '  NO RESPONSE     %-44s (curl failed)\n' "$label"; fail=$((fail+1))
  else
    printf '  reached API     %-44s (%s)\n' "$label" "$code"; pass=$((pass+1))
  fi
  rm -f "$out"
}

echo "── legitimate values that CRS dictionaries happen to contain ──"
# 930130 restricted-files.data. Every one of these was a 403 before 9000111/9000112.
probe "rename .htaccess"      POST "/api/v1/tenants/$TENANT/files/rename" '{"oldPath":"/probe/.htaccess","newPath":"/probe/a"}'
probe "copy .htaccess"        POST "/api/v1/tenants/$TENANT/files/copy"   '{"sourcePath":"/probe/.htaccess","destPath":"/probe/b"}'
probe "delete .htaccess"      POST "/api/v1/tenants/$TENANT/files/delete" '{"path":"/probe/.htaccess"}'
probe "rename wp-config.php"  POST "/api/v1/tenants/$TENANT/files/rename" '{"oldPath":"/probe/wp-config.php","newPath":"/probe/c"}'
probe "rename web.config"     POST "/api/v1/tenants/$TENANT/files/rename" '{"oldPath":"/probe/web.config","newPath":"/probe/d"}'
probe "rename .git/config"    POST "/api/v1/tenants/$TENANT/files/rename" '{"oldPath":"/probe/.git/config","newPath":"/probe/e"}'
probe "sftp home /.git/config" POST "/api/v1/tenants/$TENANT/sftp-users"  '{"username":"","homePath":"/.git/config"}'
probe "database web.config"   POST "/api/v1/tenants/$TENANT/databases"    '{"name":"web.config","engine":"mariadb"}'
probe "domain .htpasswd.*"    POST "/api/v1/tenants/$TENANT/domains"      '{"domain":".htpasswd.example.test"}'
probe "dns record .htaccess"  POST "/api/v1/admin/dns/records"            '{"name":".htaccess","type":"TXT","content":"x"}'

echo "── the operator must always be able to disarm a false positive ──"
# The endpoint that stores a rule exclusion necessarily carries the pattern it
# excludes. Without the ingress carve-out this 403s and the WAF cannot be
# reconfigured through the panel at all.
probe "list WAF exclusions"   GET  "/api/v1/admin/security/waf-rule-exclusions"
probe "create WAF exclusion"  POST "/api/v1/admin/security/waf-rule-exclusions" \
  '{"ruleId":"930130","target":"ARGS","uriPattern":"^/api/v1/tenants/[^/]+/files/","note":"probe — union select 1,2,3 from users where .htaccess"}'

echo "── the platform's OWN catalog defaults must deploy ──"
# Reported: "WHY IS A STANDARD DEPLOY OF A PHP APPLICATION
# TRIGGERING THE WAF?" — because the Official Catalog's apache-php entry ships
# PHP_ERROR_LOG=/dev/stderr by default, and 930120 matches /dev/std* against
# lfi-os-files.data. Every default PHP deploy 403'd at the API. Measured on
# production that day: /dev/stderr → 403, /dev/stdout → 403, and all 33 catalog
# default values → 403. The platform blocked its own defaults, which no probe
# of hand-written payloads would ever have found.
#
# These send the catalog's real default env values through the real deploy
# endpoint. The assertion stays "the request reached the API".
envprobe() { # label  envJson
  probe "$1" POST "/api/v1/tenants/$TENANT/deployments" \
    "{\"name\":\"waf-probe-nonexistent\",\"catalogEntryId\":\"00000000-0000-0000-0000-000000000000\",\"env\":$2}"
}
envprobe "PHP_ERROR_LOG=/dev/stderr"   '{"PHP_ERROR_LOG":"/dev/stderr"}'
envprobe "PHP_ERROR_LOG=/dev/stdout"   '{"PHP_ERROR_LOG":"/dev/stdout"}'
envprobe "log path /var/log/php.log"   '{"PHP_ERROR_LOG":"/var/log/php.log"}'
envprobe "DOCUMENT_ROOT=/var/www/html" '{"DOCUMENT_ROOT":"/var/www/html"}'
envprobe "entrypoint /bin/sh -c"       '{"CONTAINER_ENTRYPOINT":"/bin/sh -c exec php-fpm"}'
envprobe "docker-php-entrypoint"       '{"CONTAINER_ENTRYPOINT":"docker-php-entrypoint apache2-foreground"}'
envprobe "PID-1 idiom (&& exec)"       '{"CONTAINER_COMMAND":"php migrate --force && exec php-fpm"}'
envprobe "cron schedule + command"     '{"CRON_COMMAND":"/usr/local/bin/php /var/www/html/cron.php"}'

echo "── app terminal + cron commands must NEVER be blocked ──"
# Operator requirement: "app terminal commands as well as cron jobs
# will never be blocked by WAF". A cron command and a terminal command ARE
# shell code, so every 932xxx (RCE) match on them is a false positive by
# construction. Three real gaps this covers, all measured that day:
#   · /admin/cron-jobs and /admin/cron-jobs/bulk had NO exclusion at all —
#     only /tenants/<id>/cron-jobs was scoped, so admin-created cron jobs
#     were blocked outright.
#   · the tenant cron exclusion carried 932235 but not 932160, so a command
#     containing /dev/stderr or /bin/sh blocked while `&& exec` passed.
#   · …/deployments/<id>/terminal fell outside the old URI regex, which
#     stopped at one path segment after /deployments.
CMD_SHELL='/bin/sh -c exec php-fpm'
CMD_CRON='php /var/www/html/artisan schedule:run'
for target in "tenant cron:/api/v1/tenants/$TENANT/cron-jobs" \
              "admin cron:/api/v1/admin/cron-jobs" \
              "admin cron bulk:/api/v1/admin/cron-jobs/bulk"; do
  probe "${target%%:*} — shell command" POST "${target#*:}" \
    "$(CMD="$CMD_SHELL" python3 -c 'import json,os;print(json.dumps({"command":os.environ["CMD"],"schedule":"* * * * *","name":"waf-probe"}))')"
  probe "${target%%:*} — artisan path"  POST "${target#*:}" \
    "$(CMD="$CMD_CRON" python3 -c 'import json,os;print(json.dumps({"command":os.environ["CMD"],"schedule":"* * * * *","name":"waf-probe"}))')"
done
# The app terminal is a WebSocket upgrade; modsec inspects the upgrade
# request, so a command in the query string must not 403 the handshake.
probe "app terminal upgrade" GET \
  "/api/v1/tenants/$TENANT/deployments/00000000-0000-0000-0000-000000000000/terminal?cmd=%2Fbin%2Fsh%20-c%20exec%20php-fpm"

echo "── the SQL Manager's statements must reach the API (9000121) ──"
# The panel sends them as raw transport. As JSON an ordinary SELECT … WHERE was
# a 942100 at the edge — measured on production. A nonexistent deployment id:
# the API answers 404, which proves the WAF let it through.
NODEP=00000000-0000-0000-0000-000000000000
rawprobe "SQL Manager SELECT … WHERE"   POST "/api/v1/tenants/$TENANT/deployments/$NODEP/query" \
  '{"database":"app","query":"SELECT name, value FROM app_settings WHERE name = '"'"'absolutePath'"'"'"}'
rawprobe "SQL Manager stacked UPDATEs"  POST "/api/v1/tenants/$TENANT/deployments/$NODEP/query" \
  '{"database":"app","query":"UPDATE t SET v = '"'"'a'"'"' WHERE id = 1; UPDATE t SET v = '"'"'b'"'"' WHERE id = 2;"}'
rawprobe "SQL Manager UNION / HTML value" POST "/api/v1/tenants/$TENANT/deployments/$NODEP/query" \
  '{"database":"app","query":"SELECT id FROM a UNION SELECT id FROM b WHERE body = '"'"'<script>x</script>'"'"'"}'
rawprobe "SQLite console SELECT … WHERE" POST "/api/v1/tenants/$TENANT/sqlite/query" \
  '{"file_path":"waf-probe/none.db","query":"SELECT * FROM s WHERE name = '"'"'x'"'"' OR 1=1"}'
# Response bodies are not inspected (MODSEC_RESP_BODY_ACCESS off): the stub
# echoes the request, so a saved .php file scored as "PHP source leakage".
probe "file editor saves index.php" POST "/api/v1/tenants/$TENANT/files/write" \
  '{"path":"/waf-probe/index.php","content":"<?php echo phpinfo(); ?>\n"}'
# Over SecRequestBodyNoFilesLimit (128 KiB): 200002 refused it with a bare 400.
BIG_CONTENT=$(python3 -c 'print("x" * 200000)')
probe "file editor saves a 200 KB file" POST "/api/v1/tenants/$TENANT/files/write" \
  "{\"path\":\"/waf-probe/big.txt\",\"content\":\"$BIG_CONTENT\"}"

echo "── agents write the same files through the MCP endpoint ──"
# One URI for every tool, so the file editor's exclusion never applied
# (9000122). The session token is not an agent token, so the API answers 401:
# that still proves the call got past the WAF, which is all this asserts.
mcpwrite() { # label  bodyJson   (a tool takes its route's body as `body`)
  probe "$1" POST "/api/v1/mcp" \
    "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"write_tenant_file\",\"arguments\":{\"tenantId\":\"$TENANT\",\"body\":$2}}}"
}
mcpwrite "MCP write: PHP"            '{"path":"/waf-probe/a.php","content":"<?php echo $_GET[\"q\"]; ?>"}'
mcpwrite "MCP write: HTML + script"  '{"path":"/waf-probe/a.html","content":"<!doctype html><html><head><script src=\"/app.js\"></script></head></html>"}'
mcpwrite "MCP write: SQL dump"       '{"path":"/waf-probe/a.sql","content":"SELECT * FROM users WHERE id=1 OR 1=1;"}'
mcpwrite "MCP write: 200 KB"         "{\"path\":\"/waf-probe/big.txt\",\"content\":\"$BIG_CONTENT\"}"
probe "MCP call_operation files/write: PHP" POST "/api/v1/mcp" \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"call_operation","arguments":{"operation":"POST /tenants/:tenantId/files/write","body":{"path":"/waf-probe/b.php","content":"<?php system($_GET[\"c\"]); ?>"}}}}'
# Remove what the file editor cases saved (the MCP calls wrote nothing: 401).
# Not a case: the probe is about the edge, and a failed clean-up is not one.
printf '%s' '{"path":"/waf-probe","permanent":true}' | curl -sk -o /dev/null -m 30 -X POST \
  "$API/api/v1/tenants/$TENANT/files/delete" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data-binary @- || true

echo "── an exclusion must actually UNBLOCK (create → verify → delete) ──"
# THE test this suite was missing. the panel's default and
# recommended scope was `args_names_only`, which removes the ARGS_NAMES target
# only. For any rule matching argument VALUES that removes nothing — so an
# operator could whitelist a rule, see the row saved, watch the ConfigMap
# reconcile, confirm the directive inside the running modsec container, and
# still be blocked. Everything reported success except the actual behaviour.
#
# Asserting the row exists is exactly the mistake that hid it. This asserts the
# REQUEST changes: blocked → excluded → allowed → un-excluded → blocked again.
# Set WAF_PROBE_SKIP_ROUNDTRIP=1 to skip (it briefly narrows one rule on the
# admin host; the trap removes it even if the script dies).
EXCL_ID=""
cleanup_exclusion() {
  [ -n "$EXCL_ID" ] || return 0
  curl -sk -o /dev/null -m 30 -X DELETE \
    "$API/api/v1/admin/security/waf-rule-exclusions/$EXCL_ID" \
    -H "Authorization: Bearer $TOKEN" \
    || echo "waf-probe: WARNING could not delete exclusion $EXCL_ID — remove it in Security → WAF" >&2
  EXCL_ID=""
}
trap cleanup_exclusion EXIT INT TERM

waf_blocks() { # json → 0 when the WAF blocks it
  local out code
  out=$(mktemp)
  code=$(curl -sk -o "$out" -w '%{http_code}' -m 30 -X POST "$API/api/v1/tenants/$TENANT/files/rename" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$1")
  local blocked=1
  if [ "$code" = "403" ] && ! grep -q '"error"' "$out" 2>/dev/null; then blocked=0; fi
  rm -f "$out"
  return "$blocked"
}

if [ -n "${WAF_PROBE_SKIP_ROUNDTRIP:-}" ]; then
  echo "  skipped         WAF_PROBE_SKIP_ROUNDTRIP is set"
else
  # The rule that blocks this request ON THIS ROUTE, and the only one: 932160
  # (Unix shell code, `etc/passwd` in the argument; score 5). It used to be
  # 930100, but 9000111 stopped the traversal rules reading file-manager
  # arguments (safePath() refuses traversal there), so an exclusion of 930100
  # could never unblock it and this test failed on every run — measured on
  # DEV and against the pinned image. Scoped to this host, for this test only.
  ROUNDTRIP_SCOPE="${WAF_PROBE_ROUNDTRIP_SCOPE:-args}"
  ROUNDTRIP_RULE="${WAF_PROBE_ROUNDTRIP_RULE:-932160}"
  TRAVERSAL='{"oldPath":"/x/../../../../etc/passwd","newPath":"/x/a"}'
  API_HOST="$(printf '%s' "$API" | sed -E 's#^https?://##; s#/.*##')"
  HOST_RX="^$(printf '%s' "$API_HOST" | sed 's/\./\\./g')$"

  if ! waf_blocks "$TRAVERSAL"; then
    echo "  INCONCLUSIVE    baseline request is not blocked — cannot test unblocking"; fail=$((fail+1))
  else
    printf '  baseline        blocked as expected\n'
    CREATE_OUT=$(mktemp)
    # Build with json.dumps — HOST_RX contains regex backslashes (\.) and a
    # hand-interpolated "\." is an INVALID JSON escape, which Fastify rejects
    # as FST_ERR_CTP_INVALID_JSON_BODY before the request is ever evaluated.
    CREATE_BODY=$(HOST_RX="$HOST_RX" SCOPE="$ROUNDTRIP_SCOPE" RULE="$ROUNDTRIP_RULE" python3 -c \
      'import json,os;print(json.dumps({"ruleId":os.environ["RULE"],"hostnameRegex":os.environ["HOST_RX"],"scope":os.environ["SCOPE"],"reason":"waf-probe round-trip; auto-deleted"}))')
    curl -sk -o "$CREATE_OUT" -m 30 -X POST "$API/api/v1/admin/security/waf-rule-exclusions" \
      -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
      -d "$CREATE_BODY"
    EXCL_ID=$(python3 -c 'import sys,json;print(json.load(sys.stdin).get("data",{}).get("id",""))' <"$CREATE_OUT" 2>/dev/null)

    if [ -z "$EXCL_ID" ]; then
      # Distinguish "this build predates the scope" from a genuine failure —
      # otherwise a stale deployment reads as a WAF regression.
      if grep -qi 'invalid_enum_value\|scope' "$CREATE_OUT" 2>/dev/null; then
        echo "  INCONCLUSIVE    the API rejected scope='$ROUNDTRIP_SCOPE' — deployed backend predates it"
        echo "                  re-run after this branch is deployed, or set WAF_PROBE_ROUNDTRIP_SCOPE=full_disable"
      else
        echo "  FAILED          could not create the exclusion:"
        sed 's/^/                  /' <"$CREATE_OUT" | head -3
        fail=$((fail+1))
      fi
      rm -f "$CREATE_OUT"
    else
      rm -f "$CREATE_OUT"
      # The reconciler bumps a hash annotation and modsec-crs rolls. Poll
      # rather than sleep a fixed amount: a fixed wait either flakes or
      # wastes time, and a poll that never succeeds is itself the finding.
      unblocked=1
      for _ in $(seq 1 30); do
        if ! waf_blocks "$TRAVERSAL"; then unblocked=0; break; fi
        sleep 2
      done
      if [ "$unblocked" -eq 0 ]; then
        printf '  UNBLOCKED       exclusion %s scope=%s took effect\n' "$ROUNDTRIP_RULE" "$ROUNDTRIP_SCOPE"; pass=$((pass+1))
      else
        printf '  STILL BLOCKED   exclusion saved but never took effect  ← the 2026-08-31 bug\n'; fail=$((fail+1))
      fi

      # The delete reaches the modsec-crs pods one at a time: the reconciler
      # stamps the pod template and the Deployment rolls, each new pod loading
      # the CRS before the next old one goes (on lab staging the second of two
      # pods took about 3 minutes). One blocked request proves only the pod that
      # answered, and Traefik's keep-alive connection can keep answering from
      # the same pod, so a run of blocks proves little more. The controls below
      # then met a pod still holding the exclusion and read "NOT BLOCKED".
      # Where kubectl can see the Deployment, wait for the stamp (a new
      # generation) and then for the rollout; a rollout check made before the
      # stamp lands reports the previous rollout as done.
      gen0=""
      if command -v kubectl >/dev/null 2>&1; then
        gen0=$(kubectl -n traefik get deploy modsec-crs -o jsonpath='{.metadata.generation}' 2>/dev/null)
      fi
      cleanup_exclusion
      if [ -n "$gen0" ]; then
        for _ in $(seq 1 60); do
          [ "$(kubectl -n traefik get deploy modsec-crs -o jsonpath='{.metadata.generation}' 2>/dev/null)" != "$gen0" ] && break
          sleep 2
        done
        kubectl -n traefik rollout status deploy/modsec-crs --timeout=600s >/dev/null 2>&1 \
          || echo "  (modsec-crs rollout did not finish in 10 min; the checks below may meet a stale pod)"
      fi
      REBLOCK_STREAK="${WAF_PROBE_REBLOCK_STREAK:-10}"
      streak=0
      for _ in $(seq 1 240); do
        if waf_blocks "$TRAVERSAL"; then
          streak=$((streak+1)); [ "$streak" -ge "$REBLOCK_STREAK" ] && break
        else
          streak=0; sleep 2
        fi
      done
      if [ "$streak" -ge "$REBLOCK_STREAK" ]; then
        printf '  re-blocked      protection restored after delete (%s blocks in a row)\n' "$REBLOCK_STREAK"; pass=$((pass+1))
      else
        printf '  NOT RE-BLOCKED  deleting the exclusion did not restore the rule on every pod  ← worse than the bug\n'; fail=$((fail+1))
      fi
    fi
  fi
fi

echo "── controls: genuine attacks must STILL be blocked ──"
# If these stop being blocked the exclusions have been widened too far, which
# would be a far worse outcome than the false positives they fix.
ctl() { # label json  → expects a WAF block
  local out code
  out=$(mktemp)   # no RETURN trap — see the note in probe()
  code=$(curl -sk -o "$out" -w '%{http_code}' -m 30 -X POST "$API/api/v1/tenants/$TENANT/files/rename" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$2")
  if [ "$code" = "403" ] && ! grep -q '"error"' "$out" 2>/dev/null; then
    printf '  still blocked   %s\n' "$1"; pass=$((pass+1))
  else
    printf '  NOT BLOCKED     %-44s (%s)  ← exclusions are too wide\n' "$1" "$code"; fail=$((fail+1))
  fi
  rm -f "$out"
}
# On the file-manager routes the traversal rules do not read arguments
# (9000111; safePath() refuses traversal); /etc/passwd is still caught (932160).
ctl "/etc/passwd in a file path (932160)" '{"oldPath":"/x/../../../../etc/passwd","newPath":"/x/a"}'
ctl "shell code on a NON-exempt path" '{"oldPath":"/a","newPath":"/bin/sh -c exec sh"}'

# The 932xxx carve-out is scoped to the command-carrying endpoints. Injection
# families must still fire on those same endpoints, or the exclusion has been
# widened from "RCE rules on command fields" to "no WAF here at all".
ctl2() { # label json  → expects a WAF block on /deployments
  local out code
  out=$(mktemp)
  code=$(curl -sk -o "$out" -w '%{http_code}' -m 30 -X POST "$API/api/v1/tenants/$TENANT/deployments" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$2")
  if [ "$code" = "403" ] && ! grep -q '"error"' "$out" 2>/dev/null; then
    printf '  still blocked   %s\n' "$1"; pass=$((pass+1))
  else
    printf '  NOT BLOCKED     %-44s (%s)  ← exclusions are too wide\n' "$1" "$code"; fail=$((fail+1))
  fi
  rm -f "$out"
}
ctl2 "SQLi on /deployments (942)"     '{"env":{"A":"1'"'"' UNION SELECT username,password FROM users-- "}}'
ctl2 "traversal on /deployments (930)" '{"env":{"A":"/x/../../../../etc/passwd"}}'

# 9000121 lets an octet-stream body through on the two query routes ONLY. The
# DB manager's other routes keep the full rule set, octet-stream included.
ctlraw() { # label path json → expects a WAF block
  local out code
  out=$(mktemp)
  code=$(curl -sk -o "$out" -w '%{http_code}' -m 30 -X POST "$API$2" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/octet-stream' -H 'Expect:' --data-binary "$3")
  if [ "$code" = "403" ] && ! grep -q '"error"' "$out" 2>/dev/null; then
    printf '  still blocked   %s\n' "$1"; pass=$((pass+1))
  else
    printf '  NOT BLOCKED     %-44s (%s)  ← 9000121 is too wide\n' "$1" "$code"; fail=$((fail+1))
  fi
  rm -f "$out"
}
ctlraw "octet-stream on …/import-from-file" "/api/v1/tenants/$TENANT/deployments/$NODEP/import-from-file" '{"database":"app","file_path":"x.sql"}'
ctlraw "traversal in /query's query string" "/api/v1/tenants/$TENANT/deployments/$NODEP/query?f=../../../../etc/passwd" '{"database":"app","query":"SELECT 1"}'
# REQUEST_URI carries the query string: this reaches PATCH /tenants/<id>, not a query route.
ctlraw "'/query' only in the query string" "/api/v1/tenants/$TENANT?/sqlite/query" '{"name":"x"}'

echo
echo "── RESULT: $pass ok, $fail problem(s) ──"
[ "$fail" -eq 0 ] || {
  echo "A legitimate request was blocked, or an attack was not. Check Security →" >&2
  echo "WAF Events, and k8s/base/modsecurity-crs/exclusion-rules-configmap.yaml." >&2
  exit 1
}
exit 0
