/**
 * CrowdSec — Banned IPs admin service.
 *
 * Wraps the in-cluster CrowdSec Local API (LAPI). Reads use the
 * bouncer key (HTTP); writes (manual ban / unban) shell out to `cscli`
 * inside the CrowdSec pod via `kubectl exec` because the LAPI
 * machine-auth path is not exposed to the platform.
 *
 * Manual bans added by this UI are prefixed with `MANUAL_BAN_REASON_PREFIX`
 * in the scenario field so the list endpoint can flag them as
 * operator-added vs automatic (community blocklist / scenario hits).
 *
 * Cluster-wide enforcement coverage is provided by the Traefik
 * DaemonSet — every node's Traefik replica queries the same LAPI on
 * every request via the crowdsec middleware. We surface the
 * traefik-pods-vs-nodes count in the status response so an operator
 * can see at a glance whether enforcement is universal.
 */

import * as k8s from '@kubernetes/client-node';
import { Buffer } from 'node:buffer';
import { createKubeConfig } from '../container-console/service.js';
import { cscliExec, findCrowdsecPodName, parseCscliJson } from './cscli-exec.js';
import { isNotFound, isConflict } from '../../shared/k8s-errors.js';
import { MERGE_PATCH } from '../../shared/k8s-patch.js';
import { CROWDSEC_DECISIONS_MAX_LIMIT } from '@insula/api-contracts';
import type {
  CrowdsecAddBanRequest,
  CrowdsecBouncer,
  CrowdsecCoverage,
  CrowdsecDecision,
  CrowdsecListDecisionsQuery,
  CrowdsecListDecisionsResponse,
  CrowdsecMachine,
  CrowdsecStatus,
  CrowdsecAddedBy,
} from '@insula/api-contracts';

const CROWDSEC_NAMESPACE = 'crowdsec';

/** Between two pod deletions during a sequential LAPI roll. */
const LAPI_ROLL_POLL_MS = 2_000;
const LAPI_ROLL_READY_TIMEOUT_MS = 120_000;
// Platform-api uses its own pre-registered bouncer key so it shows up
// as a single named bouncer "platform-api" in `cscli bouncers list`
// instead of one per (pod IP, pod restart) tuple under the shared
// Traefik key. Bootstrap.sh's generate_platform_api_bouncer_key()
// creates this Secret + runs `cscli bouncers add platform-api -k
// <key>` so CrowdSec maps it to a stable name. Falls back to the
// shared Traefik key on clusters bootstrapped before that function
// existed — those clusters will continue to show the platform-api as
// `traefik@<pod-ip>` until they're re-bootstrapped or the secret is
// created manually (the new key + bouncer registration are
// idempotent on re-runs).
const PLATFORM_API_BOUNCER_SECRET = 'platform-api-bouncer-key';
const CROWDSEC_BOUNCER_SECRET = 'crowdsec-bouncer-key';
const CROWDSEC_BOUNCER_SECRET_KEY = 'bouncer-key';
// User-Agent for platform-api's LAPI calls. CrowdSec uses this string
// to derive the bouncer name when auto-registering. Without an explicit
// UA, Node.js's undici defaults to literally "node", which CrowdSec
// logs as "bad user agent 'node'" and registers under `traefik@<ip>`
// (suffixing onto the shared Traefik bouncer name). Setting a
// distinguishable UA + using our own pre-registered bouncer key
// keeps platform-api as a single entry instead of one per pod IP.
const PLATFORM_API_USER_AGENT = 'Hosting-Platform-Admin/1.0';
const LAPI_BASE_URL = process.env.CROWDSEC_LAPI_URL ?? 'http://crowdsec.crowdsec.svc.cluster.local:8080';
const TRAEFIK_NAMESPACE = 'traefik';
const TRAEFIK_DAEMONSET = 'traefik';
const MODSEC_LABEL_SELECTOR = 'app.kubernetes.io/name=modsec-crs';

/**
 * All bans added through this UI carry this prefix in the scenario/reason
 * field. Used to distinguish operator-added bans from automatic ones
 * (community blocklist, scenario triggers) on the listing screen.
 */
export const MANUAL_BAN_REASON_PREFIX = 'admin-panel:';

/**
 * PERMANENT operator bans — the "Permanent" duration of the Add manual ban
 * modal (formerly the separate Static Blocklist). Distinguished from timed
 * manual bans by the prefix so the list can flag them staticByOperator=true.
 * The prefix is persisted in every existing decision, so it keeps its name.
 */
export const MANUAL_STATIC_BAN_REASON_PREFIX = 'admin-panel-static:';

/**
 * Bans written by the WAF auto-ban scheduler.
 *
 * The scheduler calls the same `addBan` helper an operator does, with
 * actor='autoban-scheduler', so its scenario is
 * `admin-panel:autoban-scheduler:auto-ban:<rules…>` — which starts with
 * MANUAL_BAN_REASON_PREFIX. Until this constant existed, every automatic
 * ban was therefore reported as `manualByOperator: true` and rendered in
 * the Banned IPs table as though a human had clicked it. The actor
 * segment is the reliable discriminator: it comes from the authenticated
 * caller, so an operator cannot spoof it by typing a reason.
 */
export const AUTO_BAN_SCENARIO_PREFIX = 'admin-panel:autoban-scheduler:';

// 100 years — effectively permanent. CrowdSec stores decisions with
// an absolute `until` timestamp, so there is no "never expires" sentinel
// flag; the longest practical duration is the safety story. Verified
// against cscli: `--duration 876000h` parses cleanly,
// rounds to `875999h59m57s`, and Go's time.Duration int64 has plenty of
// headroom (max ~292 years). Exported so the admin route response can
// echo back the same value the cscli call used (instead of the old
// hardcoded '8760h' string that lied to callers after the bump).
export const STATIC_BAN_DURATION = '876000h';

const LAPI_HTTP_TIMEOUT_MS = 8_000;

// ─── KubeConfig loading + bouncer key caching ──────────────────────────

// Module-level cache — single-process Fastify deployment today. If the
// platform scales to multiple platform-api replicas, each replica holds
// its own copy; on Secret rotation, every replica picks up the new key
// within BOUNCER_KEY_TTL_MS independently. Move to Redis if cross-replica
// invalidation matters (the platform already uses Redis for other TTL
// caches).
let cachedBouncerKey: { value: string; loadedAt: number } | null = null;
const BOUNCER_KEY_TTL_MS = 5 * 60 * 1000;

async function loadBouncerKey(kc: k8s.KubeConfig): Promise<string> {
  if (cachedBouncerKey && Date.now() - cachedBouncerKey.loadedAt < BOUNCER_KEY_TTL_MS) {
    return cachedBouncerKey.value;
  }
  const core = kc.makeApiClient(k8s.CoreV1Api);
  // Prefer the platform-api-specific Secret (pre-registered via
  // cscli bouncers add by bootstrap.sh). Falls back to the shared
  // Traefik bouncer key on clusters bootstrapped before that path
  // existed — those see the old per-pod-IP entries until the
  // operator re-runs bootstrap or creates the new Secret manually.
  let secret: { data?: Record<string, string> } | null = null;
  let usedName = PLATFORM_API_BOUNCER_SECRET;
  try {
    secret = (await core.readNamespacedSecret({
      name: PLATFORM_API_BOUNCER_SECRET,
      namespace: CROWDSEC_NAMESPACE,
    })) as unknown as { data?: Record<string, string> };
  } catch (err) {
    // Only a TRUE 404 falls back to the shared Traefik key. Network
    // errors, 5xx, auth failures, etc. re-throw — silently swallowing
    // them into the fallback path would be a security regression
    // (platform-api would use the wrong key on transient API-server
    // blips, possibly authenticating as a different bouncer).
    // statusCode is the @kubernetes/client-node HTTP status; code is
    // a Node.js errno (ECONNRESET, etc.) — only the numeric 404
    // match counts as a real "Secret doesn't exist" signal.
    const e = err as { statusCode?: unknown; code?: unknown };
    const isHttp404 = e.statusCode === 404 || e.code === 404;
    if (!isHttp404) throw err;
    // Backward-compat fallback to the shared Traefik bouncer key.
    secret = (await core.readNamespacedSecret({
      name: CROWDSEC_BOUNCER_SECRET,
      namespace: CROWDSEC_NAMESPACE,
    })) as unknown as { data?: Record<string, string> };
    usedName = CROWDSEC_BOUNCER_SECRET;
  }
  const data = secret?.data ?? {};
  const b64 = data[CROWDSEC_BOUNCER_SECRET_KEY];
  if (!b64) {
    throw new Error(`Secret ${CROWDSEC_NAMESPACE}/${usedName} missing key "${CROWDSEC_BOUNCER_SECRET_KEY}"`);
  }
  const decoded = Buffer.from(b64, 'base64').toString('utf-8').trim();
  cachedBouncerKey = { value: decoded, loadedAt: Date.now() };
  return decoded;
}

// ─── LAPI HTTP helpers ─────────────────────────────────────────────────

interface LapiRawDecision {
  id?: number;
  origin?: string;
  type?: string;
  scope?: string;
  value?: string;
  scenario?: string;
  duration?: string;
  simulated?: boolean;
}

/**
 * The bouncer name CrowdSec sees us as. Matches what bootstrap.sh's
 * generate_platform_api_bouncer_key() registers via `cscli bouncers
 * add platform-api -k <key>`. Used by:
 *   - reregisterPlatformApiBouncer() — self-heal on 403
 *   - pruneStaleBouncersExcept()    — never prune our own registration
 */
export const PLATFORM_API_BOUNCER_NAME = 'platform-api';

/**
 * Re-register the platform-api bouncer with CrowdSec, using the key
 * stored in the k8s Secret. Called when LAPI returns 403 (bouncer
 * registration lost — e.g. CrowdSec pod restarted with ephemeral
 * storage, the prune scheduler caught us during a long idle window,
 * or an operator manually deleted the entry).
 *
 * Idempotent via delete-then-add: cscli refuses to overwrite an
 * existing bouncer name, and `bouncers add` is what generates a NEW
 * key by default — so we delete first (no-op if absent), then add
 * with `-k <our-key>` to keep the Secret's key value authoritative.
 *
 * Returns true on success, false on any failure (caller decides
 * whether to retry the LAPI call or bubble up). Errors are logged
 * by the caller because we don't take a `log` here — the function
 * is intentionally narrow.
 */
async function reregisterPlatformApiBouncer(
  kc: k8s.KubeConfig,
  key: string,
): Promise<boolean> {
  try {
    const podName = await findCrowdsecPodName(kc);
    // `delete` may fail with "bouncer not found" — that's the normal
    // self-heal path. Swallow and continue to `add`.
    await cscliExec(kc, podName, ['bouncers', 'delete', PLATFORM_API_BOUNCER_NAME]).catch(() => {});
    // `add -k <key>` — the bootstrap.sh comment notes the short -k form
    // is reliable via `kubectl exec` whereas --key was observed to be
    // silently ignored. Stick with -k here too.
    await cscliExec(kc, podName, ['bouncers', 'add', PLATFORM_API_BOUNCER_NAME, '-k', key]);
    return true;
  } catch {
    return false;
  }
}

// Coalesce concurrent self-heal attempts onto one promise. Without
// this, N parallel lapiGet calls that all hit 403 would each spawn
// their own cscli delete+add cycle (and could race on the cscli's
// sqlite). One coalesced re-register caps the load.
//
// Cross-replica caveat: this is module-level state in a single Node
// process. With multiple platform-api replicas, each pod has its own
// `inFlightReregister`. The cscli sqlite (single-writer WAL) serialises
// the actual delete+add at the DB level, so cross-replica races resolve
// safely — replica A's `add` wins; replica B's `add` errors with
// "bouncer already exists" and `reregisterPlatformApiBouncer` returns
// false. Replica B's next lapiGet (or next heartbeat tick) will then
// see a valid registration and succeed. Acceptable degraded behaviour;
// no Redis-coordinated lock needed.
let inFlightReregister: Promise<boolean> | null = null;

// Lightweight fetcher used for the initial attempt AND the retry.
// Each call gets its own AbortController + timeout so the retry path
// after a slow self-heal doesn't inherit an already-aborted signal
// from the initial attempt's timeout (which was the actual failure
// mode in degraded-CrowdSec scenarios: initial fetch times out → ctrl
// aborts → reregister runs ~5-15s → retry fetch sees aborted signal →
// rejects instantly → operator sees "self-heal didn't help").
async function lapiGetOnce(path: string, key: string): Promise<Response> {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), LAPI_HTTP_TIMEOUT_MS);
  try {
    // User-Agent is required: Node.js's undici defaults to literally
    // "node", which CrowdSec rejects as "bad user agent" and falls
    // back to creating a per-source-IP bouncer entry under the
    // shared Traefik bouncer name. Setting an explicit UA + using
    // the platform-api-specific pre-registered bouncer key keeps
    // CrowdSec mapping to a single stable bouncer entry.
    return await fetch(`${LAPI_BASE_URL}${path}`, {
      headers: {
        'X-Api-Key': key,
        'Accept': 'application/json',
        'User-Agent': PLATFORM_API_USER_AGENT,
      },
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function lapiGet<T>(path: string, key: string, kc?: k8s.KubeConfig): Promise<T> {
  let res = await lapiGetOnce(path, key);
  if (res.status === 403 && kc) {
    // Self-heal: bouncer registration lost (pod restart with ephemeral
    // storage, prune scheduler caught us during a long idle window,
    // etc.). Re-register from the Secret's key — same value, just
    // re-stamped into CrowdSec's sqlite — and retry ONCE. Coalesce
    // concurrent attempts onto a single inFlight promise so a thundering
    // herd of admin-panel tabs doesn't spawn N parallel cscli runs.
    if (!inFlightReregister) {
      inFlightReregister = reregisterPlatformApiBouncer(kc, key).finally(() => {
        inFlightReregister = null;
      });
    }
    const healed = await inFlightReregister;
    if (healed) {
      res = await lapiGetOnce(path, key);
    }
  }
  if (!res.ok) {
    // 403 still means the bouncer key was rejected after self-heal
    // (or kc wasn't provided so we couldn't try). Surface a remediation
    // hint instead of the bare status code so operators can fix it
    // without spelunking logs.
    if (res.status === 403) {
      throw new Error(
        `LAPI GET ${path} → HTTP 403 (bouncer key rejected after self-heal attempt; check the Secret crowdsec/${PLATFORM_API_BOUNCER_SECRET} key matches what CrowdSec stores, or re-run \`scripts/bootstrap.sh --resume-from-phase3\`)`,
      );
    }
    throw new Error(`LAPI GET ${path} → HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

async function lapiHealth(): Promise<{ healthy: boolean; error: string | null }> {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), LAPI_HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(`${LAPI_BASE_URL}/health`, {
      headers: { 'User-Agent': PLATFORM_API_USER_AGENT },
      signal: ctrl.signal,
    });
    return { healthy: res.ok, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { healthy: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timeout);
  }
}

// cscli exec helper moved to cscli-exec.ts (shared with allowlists).

// ─── Decision shape mapping ───────────────────────────────────────────

/**
 * Map CrowdSec's raw `origin` + scenario onto the platform's own vocabulary.
 *
 * Derived HERE rather than in the panel so every consumer agrees on one set of
 * prefix rules. The order matters: the auto-ban scheduler bans through the same
 * `addBan` helper an operator does, so its scenario ALSO starts with
 * `admin-panel:` — check the more specific prefixes first or every automatic
 * ban reads as a human action, which is a bug this table already shipped once.
 */
export function deriveAddedBy(origin: string, scenario: string): CrowdsecAddedBy {
  if (origin === 'cscli') {
    if (scenario.startsWith(MANUAL_STATIC_BAN_REASON_PREFIX)) return 'static-list';
    if (scenario.startsWith(AUTO_BAN_SCENARIO_PREFIX)) return 'auto-ban-waf';
    if (scenario.startsWith(MANUAL_BAN_REASON_PREFIX)) return 'operator';
    // cscli with no platform prefix: added on the host, outside this panel.
    return 'external';
  }
  // Our own log-processing agent. Named for what it IS, not for the CrowdSec
  // internal that produced it — "crowdsec" reads as third-party to operators.
  if (origin === 'crowdsec') return 'auto-ban-traffic';
  if (origin === 'CAPI' || origin === 'capi') return 'community';
  return 'external';
}

/**
 * Split an operator ban's scenario into who added it and what they typed.
 *
 *   admin-panel:<actor>:<reason>          — timed operator ban
 *   admin-panel-static:<actor>:<reason>   — permanent operator ban
 *
 * The actor is the authenticated caller's user id, so stripping only the
 * prefix — what the panel used to do — printed `<user id>:probing /.env` as
 * the reason. Split ONCE, at the first colon after the prefix: a user id has
 * no colon, a reason may well have one.
 *
 * null for everything that is not an operator ban, including the auto-ban
 * scheduler, whose scenario shares the `admin-panel:` prefix.
 */
export function parseOperatorScenario(
  origin: string,
  scenario: string,
): { actor: string | null; reason: string } | null {
  const kind = deriveAddedBy(origin, scenario);
  if (kind !== 'operator' && kind !== 'static-list') return null;
  const prefix = kind === 'static-list' ? MANUAL_STATIC_BAN_REASON_PREFIX : MANUAL_BAN_REASON_PREFIX;
  const rest = scenario.slice(prefix.length);
  const sep = rest.indexOf(':');
  // No actor segment: written by something other than addBan/addStaticBan.
  if (sep === -1) return { actor: null, reason: rest.trim() };
  return { actor: rest.slice(0, sep) || null, reason: rest.slice(sep + 1).trim() };
}

function parseLapiDecision(d: LapiRawDecision): CrowdsecDecision | null {
  const idNum = typeof d.id === 'number' ? d.id : Number(d.id);
  const origin = String(d.origin ?? '');
  const type = String(d.type ?? '');
  const scope = String(d.scope ?? '');
  const value = String(d.value ?? '');
  const scenario = String(d.scenario ?? '');
  const duration = String(d.duration ?? '');
  if (!Number.isFinite(idNum) || !value) return null;
  // Validate enums — drop unknown values rather than throw.
  if (type !== 'ban' && type !== 'captcha' && type !== 'throttle' && type !== 'mfa') return null;
  if (scope !== 'Ip' && scope !== 'Range' && scope !== 'Country' && scope !== 'AS') return null;
  return {
    id: idNum,
    origin,
    type,
    scope,
    value,
    scenario,
    duration,
    expiresAt: parseDurationToAbsolute(duration),
    // manualByOperator excludes auto-bans: the scheduler's scenario also
    // starts with MANUAL_BAN_REASON_PREFIX, so without the `&& !auto` an
    // automatic ban claims a human did it.
    manualByOperator: origin === 'cscli'
      && scenario.startsWith(MANUAL_BAN_REASON_PREFIX)
      && !scenario.startsWith(AUTO_BAN_SCENARIO_PREFIX),
    staticByOperator: origin === 'cscli' && scenario.startsWith(MANUAL_STATIC_BAN_REASON_PREFIX),
    autoBanned: origin === 'cscli' && scenario.startsWith(AUTO_BAN_SCENARIO_PREFIX),
    addedBy: deriveAddedBy(origin, scenario),
    simulated: Boolean(d.simulated),
    operatorReason: parseOperatorScenario(origin, scenario)?.reason || null,
    // Resolved by the route, which has the database; see crowdsec-ban-list.ts.
    addedByName: null,
  };
}

/**
 * Best-effort: CrowdSec durations come as "4h3m12s" / "29d" / "1m". Map
 * to an absolute ISO timestamp relative to "now" so the UI can render
 * "expires in 4h" / sort by expiry. Returns null for unparseable inputs.
 */
function parseDurationToAbsolute(duration: string): string | null {
  const re = /(-?)(\d+)([smhd])/g;
  let totalMs = 0;
  let sign = 1;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(duration)) !== null) {
    matched = true;
    if (m[1] === '-') sign = -1;
    const n = Number(m[2]);
    const unit = m[3];
    const mult = unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    totalMs += n * mult;
  }
  if (!matched) return null;
  return new Date(Date.now() + sign * totalMs).toISOString();
}

// ─── Public service surface ────────────────────────────────────────────

/**
 * Heartbeat helper for crowdsec-bouncer-heartbeat-scheduler. Calls the
 * same `/v1/decisions` endpoint a real bouncer would, which bumps
 * CrowdSec's `last_pull` timestamp on the platform-api bouncer
 * registration and prevents the 24h prune scheduler from harvesting
 * us during idle windows. Returns the number of decisions seen so the
 * scheduler can log non-zero ticks as a coarse health signal.
 */
export async function fetchDecisionsHeartbeat(
  kubeconfigPath: string | undefined,
): Promise<number> {
  const kc = createKubeConfig(kubeconfigPath);
  const key = await loadBouncerKey(kc);
  const raw = await lapiGet<LapiRawDecision[] | null>('/v1/decisions', key, kc);
  return (raw ?? []).length;
}

export async function listDecisions(
  kubeconfigPath: string | undefined,
  query: CrowdsecListDecisionsQuery,
): Promise<CrowdsecListDecisionsResponse> {
  const kc = createKubeConfig(kubeconfigPath);
  const key = await loadBouncerKey(kc);
  // Platform reads ask the LAPI for platform origins only. The list polls
  // every 15s and the dashboard counts from the same read; production held
  // ~16k community decisions against a handful of platform ones, all fetched
  // to be discarded. `origins` is an exact match on the decision origin
  // (verified on DEV against crowdsec, cscli and cscli-import decisions), so
  // it selects what isPlatformOrigin keeps. applyDecisionFilters still
  // filters, so a LAPI that ignored the parameter could not widen the list.
  // The community view is "every OTHER origin", which `origins` cannot
  // express, so it still reads everything.
  const source = query.source ?? 'platform';
  const path = source === 'platform'
    ? `/v1/decisions?origins=${PLATFORM_ORIGINS.join(',')}`
    : '/v1/decisions';
  // Pass kc so lapiGet can self-heal on 403 (re-register bouncer + retry).
  const raw = await lapiGet<LapiRawDecision[] | null>(path, key, kc);
  const all = (raw ?? []).map(parseLapiDecision).filter((d): d is CrowdsecDecision => d !== null);
  return applyDecisionFilters(all, query);
}

/**
 * Origins this platform is responsible for.
 *
 *   cscli    — written by us: operator manual bans, static bans, the auto-ban
 *              scheduler (all go through cscliExec).
 *   crowdsec — decided by OUR OWN log-processing agent. The crowdsec-agent
 *              DaemonSet tails Traefik's access log, runs the http-probing /
 *              http-crawl scenarios and posts the alerts to this LAPI; the
 *              resulting decisions carry origin "crowdsec", not "cscli".
 *
 * Treating only `cscli` as platform would file every scenario detection the
 * agent makes under "community" — hiding them from the Banned IPs table and
 * showing them in the community viewer under "not this platform's decisions",
 * which is false. Anything else (CAPI, console blocklists, third-party lists)
 * is genuinely external.
 */
export const PLATFORM_ORIGINS: readonly string[] = ['cscli', 'crowdsec'];

export function isPlatformOrigin(origin: string): boolean {
  return PLATFORM_ORIGINS.includes(origin);
}

/**
 * Filter + page a decision set. Pure, and separated from the LAPI fetch so the
 * behaviour that actually bit operators — source scoping and paging — can be
 * tested without a cluster.
 */
export function applyDecisionFilters(
  all: readonly CrowdsecDecision[],
  query: CrowdsecListDecisionsQuery,
): CrowdsecListDecisionsResponse {
  let filtered = [...all];
  // Source FIRST, and defaulting to 'platform'. The Banned-IPs table is about
  // what this platform decided; on production it was returning 16,220 community
  // decisions alongside 2 platform ones, which buried every operator action.
  const source = query.source ?? 'platform';
  if (source === 'platform') filtered = filtered.filter((d) => isPlatformOrigin(d.origin));
  else if (source === 'community') filtered = filtered.filter((d) => !isPlatformOrigin(d.origin));
  if (query.scope) filtered = filtered.filter((d) => d.scope === query.scope);
  // Permanent is a duration of the manual-ban modal, so it counts as manual.
  if (query.manualOnly) filtered = filtered.filter((d) => d.manualByOperator || d.staticByOperator);
  if (query.staticOnly) filtered = filtered.filter((d) => d.staticByOperator);
  if (query.autoOnly) filtered = filtered.filter((d) => d.autoBanned);
  if (query.q) {
    const q = query.q.toLowerCase();
    filtered = filtered.filter((d) => d.value.toLowerCase().includes(q));
  }
  // totalMatching is captured BEFORE paging: an empty page and an empty result
  // set look identical otherwise, which is how the static-ban list read as
  // "nothing was added" while the ban was sitting in the LAPI.
  const totalMatching = filtered.length;
  const offset = query.offset ?? 0;
  // An unspecified limit is only safe for the platform view, which is small by
  // construction. The community feed held 16,220 rows on production, so default
  // it to the page cap rather than trusting every present and future caller to
  // remember to page.
  const limit = query.limit
    ?? (source === 'platform' ? totalMatching : CROWDSEC_DECISIONS_MAX_LIMIT);
  return {
    decisions: filtered.slice(offset, offset + limit),
    totalActive: all.length,
    totalMatching,
    limit,
    offset,
  };
}

// ─── Community blocklist (CAPI) opt-in ──────────────────────────────────

/**
 * ConfigMap carrying the CAPI switch. Flux creates it once and then leaves it
 * alone (kustomize.toolkit.fluxcd.io/reconcile: disabled), so an operator
 * toggle is not reverted on the next reconcile — the same pattern the webmail
 * feature-flag ConfigMap uses.
 */
export const CAPI_CONFIGMAP_NAME = 'crowdsec-capi-config';
export const CAPI_DISABLE_KEY = 'DISABLE_ONLINE_API';

/**
 * The image's /docker_start.sh honours DISABLE_ONLINE_API by running
 * `conf_set 'del(.api.server.online_client)'` — verified in the running image
 * . That removes registration, signal sharing AND the community
 * blocklist pull in one switch, which is exactly the scope of this setting.
 */
export async function getCommunityBlocklistEnabled(
  kubeconfigPath: string | undefined,
): Promise<boolean> {
  const kc = createKubeConfig(kubeconfigPath);
  const core = kc.makeApiClient(k8s.CoreV1Api);
  try {
    const cm = await core.readNamespacedConfigMap({ name: CAPI_CONFIGMAP_NAME, namespace: CROWDSEC_NAMESPACE });
    const raw = (cm as { data?: Record<string, string> }).data?.[CAPI_DISABLE_KEY];
    // Enabled == NOT disabled. A missing ConfigMap means the cluster predates
    // this setting, where CAPI was unconditionally on — report the truth
    // rather than the new default, or the panel would claim it is off while
    // 16k community bans are being enforced.
    return !(raw === 'true');
  } catch (err) {
    if (isNotFound(err)) return true;
    throw err;
  }
}

/**
 * Flip the switch and roll the LAPI onto it.
 *
 * Disabling also PURGES the community decisions already held. Without that the
 * operator turns it off, sees tens of thousands of bans still enforced for
 * their remaining TTL, and reasonably concludes the toggle does nothing.
 */
/**
 * Create the CAPI switch with its default (community blocklist OFF) if absent.
 *
 * WHY THE BACKEND OWNS CREATION
 *
 * capi-config.yaml carries `kustomize.toolkit.fluxcd.io/reconcile: disabled` so
 * Flux cannot revert an operator's toggle. That annotation makes Flux skip the
 * object during apply ENTIRELY — not merely skip reverting it — so Flux
 * inventories the ConfigMap and never creates it. Verified on DEV:
 * `status.inventory` listed `crowdsec_crowdsec-capi-config__ConfigMap` while
 * `kubectl get cm` returned NotFound.
 *
 * Without this the default never lands: the ConfigMap stays absent, the LAPI
 * keeps its pre-existing behaviour, and "off by default, opt-in" would be true
 * only of a cluster where somebody had already used the toggle. Same division
 * of labour as the webmail feature-flag ConfigMap: the manifest declares it,
 * the backend creates and owns it.
 *
 * Idempotent, and never overwrites an existing value — an operator who opted in
 * stays opted in across restarts.
 */
/**
 * Roll the LAPI so it re-reads the CAPI switch.
 *
 * /docker_start.sh reads DISABLE_ONLINE_API ONCE, at startup, so changing the
 * ConfigMap changes nothing in the running process. Stakater Reloader is
 * annotated on the Deployment and handles UPDATES, but it did not fire on
 * CREATION — verified on DEV: the ConfigMap was created, the pod
 * stayed 21 minutes old, `DISABLE_ONLINE_API` was empty inside the container
 * and `cscli capi status` still reported "Pulling community blocklist is
 * enabled". A security setting must not depend on a third-party controller
 * noticing, so the platform rolls it itself and Reloader is belt-and-braces.
 *
 * DELETES THE POD rather than patching a restart annotation: the Deployment is
 * Flux-managed, and Flux treats a restart annotation as drift and scales the
 * new ReplicaSet back to 0. The ReplicaSet recreates the pod from the current
 * template, which is the sanctioned path on this platform.
 *
 * Safe to do: the Traefik bouncer runs with `updateMaxFailure: -1`, so it keeps
 * enforcing its cached decisions while the LAPI is briefly away instead of
 * failing closed.
 *
 * Best effort — never fail a toggle because the roll did not happen.
 */
/**
 * Delete the community decisions the LAPI already holds.
 *
 * Disabling the feed only stops it being REFRESHED. Everything already pulled
 * stays enforced until it expires, and CAPI TTLs run long — decisions with
 * 144h remaining were observed on production. Without this, switching the feed
 * off leaves tens of thousands of bans in force for days and the operator
 * reasonably concludes the switch did nothing. On DEV, turning it off left
 * 18,770 decisions enforced.
 *
 * `--origin CAPI` is exact and scoped: it cannot touch cscli (operator, static,
 * auto-ban) or crowdsec (this platform's own agent detections) decisions.
 *
 * Best effort, and it says what happened — the feed stops refreshing either way.
 */
async function purgeCommunityDecisions(kc: k8s.KubeConfig): Promise<number> {
  try {
    const podName = await findCrowdsecPodName(kc);
    const { stdout, stderr } = await cscliExec(kc, podName, ['decisions', 'delete', '--origin', 'CAPI']);
    const m = /(\d+)\s+decision\(s\)\s+deleted/.exec(stdout + stderr);
    const n = m ? Number(m[1]) : 0;
    // eslint-disable-next-line no-console
    console.info(`[waf] purged ${n} community (CAPI) decision(s)`);
    return n;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      '[waf] could NOT purge community decisions — they stay enforced until they expire: '
      + (err instanceof Error ? err.message : String(err)),
    );
    return 0;
  }
}

async function rollCrowdsecLapi(kc: k8s.KubeConfig): Promise<number> {
  // Same cast shape as findCrowdsecPodName in cscli-exec.ts: the generated
  // client's typings and its runtime argument shape do not agree across SDK
  // versions, and this form is the one already proven against this cluster.
  const core = kc.makeApiClient(k8s.CoreV1Api);
  const pods = await (core as unknown as {
    listNamespacedPod: (args: { namespace: string; labelSelector: string }) => Promise<{
      items: { metadata?: { name?: string } }[];
    }>;
  }).listNamespacedPod({
    namespace: CROWDSEC_NAMESPACE,
    labelSelector: 'app.kubernetes.io/name=crowdsec',
  });
  const names = (pods.items ?? []).map((p) => p.metadata?.name).filter((n): n is string => Boolean(n));
  const del = core as unknown as {
    deleteNamespacedPod: (args: { name: string; namespace: string }) => Promise<unknown>;
  };
  // EVERY pod, but ONE AT A TIME, waiting for readiness in between (R35).
  //
  // Both halves matter, and each rules out a simpler version:
  //
  // Deleting them all at once was correct only while replicas was pinned to 1.
  // At two replicas it takes the whole LAPI down simultaneously — the exact
  // outage the multi-replica work exists to remove, caused by the helper meant
  // to apply a config change.
  //
  // Rolling only the first pod and leaving the rest to a later tick is worse in
  // a quieter way. Two of the three callers here — setCommunityBlocklistEnabled
  // and ensureCommunityBlocklistDefault — patch `crowdsec-capi-config`, which
  // the pod consumes through `envFrom`. Environment is read once at container
  // start, so a pod that is not rolled keeps the old setting indefinitely;
  // nothing rolls it later, and those callers exist precisely because Reloader
  // cannot be trusted to do it. The Service load-balances across both pods, so
  // an admin toggling the community blocklist off would get one pod still
  // pulling CAPI decisions and no error anywhere. Half-applied and invisible.
  //
  // Sequential-with-wait gives both: every pod ends up on the new config, and
  // at no point are all of them gone.
  let rolled = 0;
  for (const name of names) {
    await del.deleteNamespacedPod({ name, namespace: CROWDSEC_NAMESPACE });
    rolled += 1;
    // Not needed after the last one — nothing follows it into the gap.
    if (rolled < names.length) await waitForLapiReady(kc, names.length);
  }
  return rolled;
}

/**
 * Block until the LAPI Deployment is fully ready again, or give up.
 *
 * Bounded deliberately: this sits between two pod deletions, so hanging here
 * forever would leave a config change half-applied with no way out. On timeout
 * the caller proceeds to the next pod — a slow roll is recoverable, a stuck
 * one is not.
 */
async function waitForLapiReady(kc: k8s.KubeConfig, want: number): Promise<void> {
  const apps = kc.makeApiClient(k8s.AppsV1Api) as unknown as {
    readNamespacedDeployment: (a: { name: string; namespace: string }) => Promise<{
      status?: { readyReplicas?: number };
    }>;
  };
  const deadline = Date.now() + LAPI_ROLL_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, LAPI_ROLL_POLL_MS));
    try {
      const dep = await apps.readNamespacedDeployment({ name: 'crowdsec', namespace: CROWDSEC_NAMESPACE });
      if ((dep.status?.readyReplicas ?? 0) >= want) return;
    } catch {
      // Transient read failure: keep waiting rather than charging ahead.
    }
  }
}

/**
 * Roll, and SAY SO EITHER WAY.
 *
 * The first version swallowed every failure with a bare `catch {}`. On DEV the
 * ConfigMap was created and the LAPI was not rolled, and because nothing was
 * logged there was no way to tell whether the roll had failed or never run —
 * the setting was stored, not running, and silently so. A best-effort action
 * still has to report what it did.
 */
export async function rollCrowdsecLapiSafely(kc: k8s.KubeConfig, reason: string): Promise<void> {
  try {
    const n = await rollCrowdsecLapi(kc);
    // eslint-disable-next-line no-console
    console.info(`[waf] ${reason}: rolled ${n} CrowdSec LAPI pod(s) so the new setting takes effect`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[waf] ${reason}: could NOT roll the CrowdSec LAPI — the setting is stored but the running `
      + `process still has the old value until the pod restarts: `
      + (err instanceof Error ? err.message : String(err)),
    );
  }
}

export async function ensureCommunityBlocklistDefault(
  kubeconfigPath: string | undefined,
): Promise<'created' | 'present'> {
  const kc = createKubeConfig(kubeconfigPath);
  const core = kc.makeApiClient(k8s.CoreV1Api);
  try {
    await core.readNamespacedConfigMap({ name: CAPI_CONFIGMAP_NAME, namespace: CROWDSEC_NAMESPACE });
    return 'present';
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  try {
    await core.createNamespacedConfigMap({
      namespace: CROWDSEC_NAMESPACE,
      body: {
        metadata: {
          name: CAPI_CONFIGMAP_NAME,
          namespace: CROWDSEC_NAMESPACE,
          labels: {
            'app.kubernetes.io/part-of': 'hosting-platform',
            'app.kubernetes.io/component': 'waf',
          },
          annotations: { 'kustomize.toolkit.fluxcd.io/reconcile': 'disabled' },
        },
        data: { [CAPI_DISABLE_KEY]: 'true' },
      },
    });
  } catch (err) {
    // 409 AlreadyExists = another platform-api replica created it first.
    //
    // THE CREATE IS THE ARBITER, and it has to be, because this runs at boot on
    // EVERY replica. HA runs platform-api at 2-3 replicas
    // (docs/architecture/HA_MODE.md), which start together after any rollout.
    // Without this the losers would each go on to purge the decisions and
    // DELETE THE LAPI POD — up to three restarts, in seconds, of the single
    // component that gates all ingress. Kubernetes' create is atomic, so
    // exactly one replica can win it; the rest must return here having changed
    // nothing.
    if (!isConflict(err)) throw err;
    return 'present';
  }
  // PURGE FIRST, THEN ROLL — the order is load-bearing.
  //
  // The purge runs `cscli` via `kubectl exec` INTO the LAPI pod. Rolling first
  // deletes that pod, so the exec lands in a container that is shutting down:
  //   "OCI runtime exec failed: cannot exec in a stopped container"
  // Observed on DEV — the roll succeeded, the purge failed, and
  // 18,770 community decisions stayed enforced.
  //
  // Dropping what the feed already loaded matters because disabling only stops
  // the REFRESH: CAPI TTLs run to 144h, so an upgrading cluster would keep
  // blocking for days and the new default would look inert.
  await purgeCommunityDecisions(kc);
  // The pod predates the ConfigMap, so it holds no value for the switch.
  await rollCrowdsecLapiSafely(kc, 'capi-config created');
  return 'created';
}

export async function setCommunityBlocklistEnabled(
  kubeconfigPath: string | undefined,
  enabled: boolean,
): Promise<{ purged: number }> {
  const kc = createKubeConfig(kubeconfigPath);
  const core = kc.makeApiClient(k8s.CoreV1Api);
  const data = { [CAPI_DISABLE_KEY]: enabled ? 'false' : 'true' };
  try {
    // MERGE PATCH, never replace. A full PUT would carry only the fields in
    // the body and therefore DELETE `kustomize.toolkit.fluxcd.io/reconcile:
    // disabled` — the one annotation that stops Flux reverting this very
    // setting. The toggle would then un-apply itself on the next reconcile and
    // roll the fail-closed LAPI pod a second time for nothing.
    await core.patchNamespacedConfigMap(
      { name: CAPI_CONFIGMAP_NAME, namespace: CROWDSEC_NAMESPACE, body: { data } } as unknown as
        Parameters<typeof core.patchNamespacedConfigMap>[0],
      MERGE_PATCH,
    );
  } catch (err) {
    if (!isNotFound(err)) throw err;
    // Absent on clusters that predate this setting: create it complete,
    // annotation included, so it is immediately operator-owned.
    await core.createNamespacedConfigMap({
      namespace: CROWDSEC_NAMESPACE,
      body: {
        metadata: {
          name: CAPI_CONFIGMAP_NAME,
          namespace: CROWDSEC_NAMESPACE,
          labels: {
            'app.kubernetes.io/part-of': 'hosting-platform',
            'app.kubernetes.io/component': 'waf',
          },
          annotations: { 'kustomize.toolkit.fluxcd.io/reconcile': 'disabled' },
        },
        data,
      },
    });
  }

  // Purge BEFORE the roll: the purge execs into the LAPI pod, and rolling
  // first leaves it exec-ing into a stopped container (see the create path).
  const purged = enabled ? 0 : await purgeCommunityDecisions(kc);
  // Roll explicitly rather than trusting Reloader to notice.
  await rollCrowdsecLapiSafely(kc, 'community blocklist toggled');
  return { purged };
}

export async function addBan(
  kubeconfigPath: string | undefined,
  req: CrowdsecAddBanRequest,
  actor: string,
): Promise<{ message: string }> {
  const kc = createKubeConfig(kubeconfigPath);
  const podName = await findCrowdsecPodName(kc);
  // Scenario field carries the prefix + actor + reason so the listing endpoint can
  // surface "added by <actor>: <reason>" and the manualByOperator flag is reliable.
  const scenario = `${MANUAL_BAN_REASON_PREFIX}${actor}:${req.reason}`;
  // cscli uses --ip for single IPs and --range for CIDRs. Build the list
  // declaratively so reordering arguments above doesn't silently break the
  // flag swap (the previous `cscliArgs[3] = '--range'` form was fragile).
  const targetFlag = req.scope === 'Range' ? '--range' : '--ip';
  const cscliArgs = [
    'decisions', 'add',
    targetFlag, req.value,
    '--duration', req.duration,
    '--reason', scenario,
    '--type', 'ban',
  ];
  const { stdout, stderr } = await cscliExec(kc, podName, cscliArgs);
  return { message: (stdout + stderr).trim().slice(0, 500) };
}

/**
 * Permanent operator ban — the "Permanent" duration of the Add manual ban
 * modal. Same code path as addBan but with the static prefix + 100-year
 * duration. The list endpoint flags these with staticByOperator=true.
 * CrowdSec has no "never expires" flag, so a very long duration is the only
 * available expression of "permanent"; removal is the same delete-by-id as
 * any other decision.
 */
export async function addStaticBan(
  kubeconfigPath: string | undefined,
  req: { value: string; scope: 'Ip' | 'Range' | 'Country' | 'AS'; reason: string },
  actor: string,
): Promise<{ message: string }> {
  const kc = createKubeConfig(kubeconfigPath);
  const podName = await findCrowdsecPodName(kc);
  const scenario = `${MANUAL_STATIC_BAN_REASON_PREFIX}${actor}:${req.reason}`;
  const targetFlag = req.scope === 'Range' ? '--range' : '--ip';
  const cscliArgs = [
    'decisions', 'add',
    targetFlag, req.value,
    '--duration', STATIC_BAN_DURATION,
    '--reason', scenario,
    '--type', 'ban',
  ];
  const { stdout, stderr } = await cscliExec(kc, podName, cscliArgs);
  return { message: (stdout + stderr).trim().slice(0, 500) };
}

export async function deleteDecisionById(
  kubeconfigPath: string | undefined,
  id: number,
): Promise<{ message: string; deleted: number }> {
  if (!Number.isInteger(id) || id < 0) {
    throw new Error('invalid decision id');
  }
  const kc = createKubeConfig(kubeconfigPath);
  const podName = await findCrowdsecPodName(kc);
  const { stdout, stderr } = await cscliExec(kc, podName, ['decisions', 'delete', '--id', String(id)]);
  const combined = (stdout + stderr).trim();
  // cscli prints "N decision(s) deleted" — extract the count for the UI.
  const match = combined.match(/(\d+)\s+decision\(s\)\s+deleted/);
  const deleted = match ? Number(match[1]) : 0;
  return { message: combined.slice(0, 500), deleted };
}

/**
 * Prune bouncers whose last_pull is older than `olderThanSeconds`.
 *
 * Why this exists: the maxlerebourg Traefik bouncer plugin doesn't
 * send a stable name. CrowdSec auto-creates a new bouncer entry
 * `traefik@<pod-ip>` for each unique source IP. Every Traefik pod
 * restart leaves the old entry behind in CrowdSec's database forever —
 * by design, CrowdSec doesn't auto-prune. Without periodic cleanup
 * `cscli bouncers list` accumulates dozens of zombies and the
 * Banned-IPs status panel shows a confusing "8 online / 31 total".
 *
 * This wraps `cscli bouncers prune -d <olderThanSeconds>s --force`.
 * Returns the parsed pruned-count + the raw cscli output.
 *
 * `--force` is required for unattended use (cscli normally prompts
 * for y/n confirmation). The duration MUST be > the bouncer's
 * `updateIntervalSeconds` (5s in our config); we default to 24h
 * which is well above the noise floor.
 */
export async function pruneStaleBouncers(
  kubeconfigPath: string | undefined,
  olderThanSeconds: number = 24 * 60 * 60,
): Promise<{ message: string; pruned: number; olderThanSeconds: number }> {
  if (!Number.isInteger(olderThanSeconds) || olderThanSeconds < 60) {
    // Defence: never prune anything more recent than 60s. That is
    // twelve of the bouncer plugin's 5s polls, and the plugin's own
    // default interval; pruning anything younger could catch a live
    // bouncer that just happened to be between pulls.
    throw new Error('olderThanSeconds must be ≥ 60');
  }
  const kc = createKubeConfig(kubeconfigPath);
  const podName = await findCrowdsecPodName(kc);

  // Count BEFORE → run prune → count AFTER. cscli's prune output
  // format varies across versions ("No bouncers to prune.", a TABLE
  // of pruned bouncers, "Successfully deleted N bouncers" suffix
  // line, etc.) and the count can land beyond the 500-char message
  // slice. The before/after diff is bulletproof and version-agnostic.
  const beforeCount = await countBouncers(kc, podName);
  const duration = `${olderThanSeconds}s`;
  const { stdout, stderr } = await cscliExec(kc, podName, ['bouncers', 'prune', '-d', duration, '--force']);
  const afterCount = await countBouncers(kc, podName);
  const pruned = Math.max(0, beforeCount - afterCount);

  const combined = (stdout + stderr).trim();
  return { message: combined.slice(0, 500), pruned, olderThanSeconds };
}

/**
 * Helper for pruneStaleBouncers: returns the total bouncer count
 * regardless of staleness. Used to compute pruned-count via before/after
 * diff (more reliable than parsing cscli's variable output format).
 */
async function countBouncers(kc: k8s.KubeConfig, podName: string): Promise<number> {
  try {
    const { stdout } = await cscliExec(kc, podName, ['bouncers', 'list', '-o', 'json']);
    const parsed = parseCscliJson<unknown>(stdout);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

// ─── Status / coverage ─────────────────────────────────────────────────

// cscli emits snake_case (last_pull, last_push, ip_address) for bouncers
// but camelCase (machineId, ipAddress) for machines — confirmed against
// CrowdSec v1.7.0. Earlier versions of this code assumed the camelCase
// shape for both and every bouncer rendered as offline.
interface CscliMachineRow {
  machineId?: string;
  ipAddress?: string;
  last_push?: string;
  isValidated?: boolean;
}
interface CscliBouncerRow {
  name?: string;
  ip_address?: string;
  type?: string;
  last_pull?: string;
  revoked?: boolean;
}

const PULL_FRESHNESS_MS = 5 * 60_000;

async function fetchMachinesAndBouncers(kc: k8s.KubeConfig, podName: string): Promise<{
  machines: CrowdsecMachine[]; bouncers: CrowdsecBouncer[];
}> {
  const [machinesRes, bouncersRes] = await Promise.allSettled([
    cscliExec(kc, podName, ['machines', 'list', '-o', 'json']),
    cscliExec(kc, podName, ['bouncers', 'list', '-o', 'json']),
  ]);
  const machines: CrowdsecMachine[] = [];
  const bouncers: CrowdsecBouncer[] = [];
  if (machinesRes.status === 'fulfilled') {
    try {
      const parsed = parseCscliJson<CscliMachineRow[]>(machinesRes.value.stdout);
      for (const m of parsed) {
        machines.push({
          name: String(m.machineId ?? ''),
          ipAddress: String(m.ipAddress ?? ''),
          lastHeartbeatAt: m.last_push ?? null,
          online: typeof m.last_push === 'string' && (Date.now() - new Date(m.last_push).getTime()) < PULL_FRESHNESS_MS,
        });
      }
    } catch { /* swallow — machines list is best-effort */ }
  }
  if (bouncersRes.status === 'fulfilled') {
    try {
      const parsed = parseCscliJson<CscliBouncerRow[]>(bouncersRes.value.stdout);
      for (const b of parsed) {
        if (b.revoked) continue;
        bouncers.push({
          name: String(b.name ?? ''),
          ipAddress: String(b.ip_address ?? ''),
          type: String(b.type ?? ''),
          lastApiPullAt: b.last_pull ?? null,
          online: typeof b.last_pull === 'string' && (Date.now() - new Date(b.last_pull).getTime()) < PULL_FRESHNESS_MS,
        });
      }
    } catch { /* swallow */ }
  }
  return { machines, bouncers };
}

async function fetchCapiStatus(kc: k8s.KubeConfig, podName: string): Promise<{ authenticated: boolean; pullEnabled: boolean }> {
  try {
    const { stdout } = await cscliExec(kc, podName, ['capi', 'status']);
    return {
      authenticated: /successfully interact with Central API/i.test(stdout),
      pullEnabled: /Pulling community blocklist is enabled/i.test(stdout),
    };
  } catch {
    return { authenticated: false, pullEnabled: false };
  }
}

/**
 * Aggregate decision counts broken down by origin. Used to surface
 * "Community blocklist: N IPs" in the status panel.
 *
 * Uses `cscli metrics show decisions -o json` because the output is
 * AGGREGATE COUNTS (not the full decision list) — scales cleanly to
 * a 6M-entry community blocklist without OOM-ing cscliExec's stdout
 * buffer. Format:
 *   { "decisions": { "<reason>": { "<origin>": { "<action>": N }}}}
 *
 * Returns null on parse failure so callers can render "unknown"
 * rather than incorrect zeros.
 */
async function fetchDecisionCounts(kc: k8s.KubeConfig, podName: string): Promise<{
  total: number;
  byOrigin: Record<string, number>;
  communityBlocklist: number;
} | null> {
  try {
    const { stdout } = await cscliExec(kc, podName, ['metrics', 'show', 'decisions', '-o', 'json']);
    const parsed = parseCscliJson<{ decisions?: Record<string, Record<string, Record<string, number>>> }>(stdout);
    const tree = parsed.decisions ?? {};
    let total = 0;
    const byOrigin: Record<string, number> = {};
    for (const reason of Object.values(tree)) {
      for (const [origin, actions] of Object.entries(reason)) {
        for (const count of Object.values(actions)) {
          const n = Number(count);
          if (!Number.isFinite(n)) continue;
          total += n;
          byOrigin[origin] = (byOrigin[origin] ?? 0) + n;
        }
      }
    }
    return {
      total,
      byOrigin,
      // CAPI = Central API = the community blocklist (CrowdSec terminology).
      // Operators see this as "Community blocklist" in the UI.
      communityBlocklist: byOrigin.CAPI ?? 0,
    };
  } catch {
    return null;
  }
}

async function fetchScenariosCount(kc: k8s.KubeConfig, podName: string): Promise<number> {
  try {
    const { stdout } = await cscliExec(kc, podName, ['scenarios', 'list', '-o', 'json']);
    const parsed = parseCscliJson<Record<string, unknown[]> | unknown[]>(stdout);
    if (Array.isArray(parsed)) return parsed.length;
    // cscli sometimes wraps in { scenarios: [...] }
    const scen = (parsed as { scenarios?: unknown[] }).scenarios;
    return Array.isArray(scen) ? scen.length : 0;
  } catch {
    return 0;
  }
}

async function fetchCoverage(kc: k8s.KubeConfig): Promise<CrowdsecCoverage> {
  const core = kc.makeApiClient(k8s.CoreV1Api);
  const apps = kc.makeApiClient(k8s.AppsV1Api);
  let traefikPodsTotal = 0;
  let traefikPodsCovered = 0;
  let modsecPodsTotal = 0;
  let nodesTotal = 0;
  try {
    const ds = await (apps as unknown as {
      readNamespacedDaemonSet: (args: { namespace: string; name: string }) => Promise<{
        status?: { numberAvailable?: number; numberReady?: number; desiredNumberScheduled?: number };
      }>;
    }).readNamespacedDaemonSet({ namespace: TRAEFIK_NAMESPACE, name: TRAEFIK_DAEMONSET });
    traefikPodsTotal = Number(ds.status?.desiredNumberScheduled ?? 0);
    // "Covered" = ready (every ready Traefik pod has the crowdsec middleware
    // loaded via the cluster-wide Middleware resource — see
    // k8s/base/traefik/middlewares-crowdsec.yaml).
    traefikPodsCovered = Number(ds.status?.numberReady ?? 0);
  } catch { /* swallow — return zeros */ }
  try {
    const modsecPods = await (core as unknown as {
      listNamespacedPod: (args: { namespace: string; labelSelector: string }) => Promise<{
        items: { status?: { phase?: string } }[];
      }>;
    }).listNamespacedPod({ namespace: TRAEFIK_NAMESPACE, labelSelector: MODSEC_LABEL_SELECTOR });
    modsecPodsTotal = (modsecPods.items ?? []).filter((p) => p.status?.phase === 'Running').length;
  } catch { /* swallow */ }
  try {
    const nodes = await (core as unknown as {
      listNode: () => Promise<{ items: { status?: { conditions?: { type?: string; status?: string }[] } }[] }>;
    }).listNode();
    nodesTotal = (nodes.items ?? []).filter((n) =>
      n.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'),
    ).length;
  } catch { /* swallow */ }
  return { traefikPodsTotal, traefikPodsCovered, modsecPodsTotal, nodesTotal };
}

export async function getStatus(kubeconfigPath: string | undefined): Promise<CrowdsecStatus> {
  const kc = createKubeConfig(kubeconfigPath);
  // Fail soft per component — a single cscli error shouldn't blank the
  // whole status banner.
  const health = await lapiHealth();
  let podName: string | null = null;
  try { podName = await findCrowdsecPodName(kc); } catch { /* leave null */ }

  const [coverage, capi, machinesBouncers, scenariosLoaded, decisionCounts] = await Promise.all([
    fetchCoverage(kc),
    podName ? fetchCapiStatus(kc, podName) : Promise.resolve({ authenticated: false, pullEnabled: false }),
    podName ? fetchMachinesAndBouncers(kc, podName) : Promise.resolve({ machines: [], bouncers: [] }),
    podName ? fetchScenariosCount(kc, podName) : Promise.resolve(0),
    podName ? fetchDecisionCounts(kc, podName) : Promise.resolve(null),
  ]);

  return {
    lapiHealthy: health.healthy,
    lapiError: health.error,
    capiAuthenticated: capi.authenticated,
    communityBlocklistEnabled: capi.pullEnabled,
    machines: machinesBouncers.machines,
    bouncers: machinesBouncers.bouncers,
    scenariosLoaded,
    coverage,
    decisionCounts,
  };
}

// ─── Test seams (exported for unit tests) ──────────────────────────────

export const __test = {
  parseLapiDecision,
  parseDurationToAbsolute,
  applyDecisionFilters,
  isPlatformOrigin,
  MANUAL_BAN_REASON_PREFIX,
  AUTO_BAN_SCENARIO_PREFIX,
  // Self-heal entrypoints exposed for unit tests. lapiGet is the hot
  // path; reregisterPlatformApiBouncer is the helper it calls on 403.
  lapiGet,
  reregisterPlatformApiBouncer,
  // Reset coalescing state between tests so a 403 in test N doesn't
  // share the inFlightReregister promise from test N-1.
  resetInFlightReregister: (): void => {
    inFlightReregister = null;
  },
};
