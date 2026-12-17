/**
 * Default SLO rule pack (ADR-051 phase 3), derived from
 * docs/roadmap/SLI_SLO_DEFINITION.md and the incident set.
 *
 * The pack ships IN CODE so every release carries its alerting; the
 * operator can tweak thresholds / disable rules via
 * monitoring_rule_overrides (admin API) but cannot add new rules there.
 *
 * Evaluation semantics (evaluator.ts): each rule's `expr` must return a
 * value > 0 ("violated") continuously for `forSeconds` before the alert
 * fires. Rules are written so the expression yields the OFFENDING value
 * (ratio, seconds, etc.) when violated and an empty vector / 0 when
 * healthy — the optional `threshold` placeholder `$T` lets overrides
 * re-parameterise without string surgery elsewhere.
 *
 * Deliberate gaps (do not "fix" — see ADR-051):
 *   * node DISK: kubelet DiskPressure is alerted by node-health; the
 *     longhorn-headroom rule covers data disks.
 *   * pod restarts/OOM: cluster-health + node-health own object state
 *     via the K8s API (no kube-state-metrics by design).
 */

export interface SloRule {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly severity: 'warning' | 'critical';
  /**
   * MetricsQL expression. `$T` is replaced with the effective threshold
   * (default below or operator override) before querying, and
   * `$EXCLUDED_SERVICES` with the transfer routes' service labels as a regex
   * alternation (transfer-routes.ts; see renderExpr).
   *
   * IMPORTANT: any aggregation MUST carry a `by (...)` clause listing this
   * rule's `subjectLabels`. A bare `max(x) > 0` collapses every series into
   * one anonymous scalar, and the alert can then only say "something is
   * wrong" — never *what*. That is precisely how `cert-not-ready` fired for
   * months without ever naming the certificate or the tenant.
   */
  readonly expr: string;
  /**
   * Labels that identify WHICH object a firing series is about, most
   * significant first. Drives:
   *   - the `by (...)` clause the expr must use,
   *   - the per-subject alert_state row (one per object, not per rule),
   *   - the subject line in notifications and the panel.
   *
   * Empty ONLY for genuinely cluster-wide rules (whole-ingress error
   * ratio, "is monitoring up") where there is no narrower subject.
   */
  readonly subjectLabels: readonly string[];
  /** Default threshold substituted for $T (also shown in the UI). */
  readonly threshold: number;
  /** Seconds the violation must persist before firing. */
  readonly forSeconds: number;
  /**
   * How to render the metric's raw value in the alert. Without this the admin
   * saw a raw float like `0.03865979381443299`. 'ratio' → percent, 'seconds' →
   * a duration, 'count' → an integer. Defaults to 'count'.
   *
   * 'presence' means the value carries NO information and the alert omits it.
   * An `absent(x)` probe is 1 whenever it fires, and so is a per-subject
   * `count by (host) (up == 0)` — one series per host, each with the value 1.
   * Printing "Current value: 1" for those says nothing and reads like data.
   */
  readonly unit?: 'ratio' | 'seconds' | 'count' | 'presence';
  /**
   * The rule reports discrete EVENTS (a kernel OOM kill) inside a lookback
   * window, not a lasting state. Never held for a node outage
   * (node-health/outage-hold.ts): an event can be what took the node down,
   * and its window can roll past before the hold ends, so holding it would
   * lose it. A state rule held through an outage is only delayed — if it is
   * real, it is still true when the hold ends. The join window still holds
   * both.
   */
  readonly reportsEvents?: boolean;
  /**
   * The expr leaves out the routes of tenants already reported down
   * (`$REPORTED_DOWN_SERVICES`, reported-down.ts) — any reported in the last
   * this-many seconds, which must cover the expr's own window.
   */
  readonly reportedDownWindowSeconds?: number;
}

/**
 * Whether the rule's raw value is worth showing the operator at all.
 * Kept separate from formatSloValue so the decision is made once, by the
 * evaluator, rather than by every surface that renders an alert.
 */
export function sloValueIsInformative(unit: SloRule['unit']): boolean {
  return unit !== 'presence';
}

/** Render a raw metric value for humans, per the rule's unit. */
export function formatSloValue(value: number, unit: SloRule['unit'] = 'count'): string {
  if (!Number.isFinite(value)) return 'n/a';
  switch (unit) {
    case 'ratio':
      return `${(value * 100).toFixed(2)}%`;
    case 'seconds':
      return formatSeconds(value);
    case 'count':
    case 'presence':
    default:
      // 'presence' formats as an integer for any surface that asks, but the
      // evaluator gates on sloValueIsInformative and never asks.
      return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }
}

/**
 * Duration formatter. Handles NEGATIVE values (a `mail-cert-expiry` alert on an
 * already-expired certificate yields `expiration - now < 0`) by scaling the
 * magnitude and keeping the sign — otherwise `-172800` rendered as the
 * unreadable `-172800000ms`, exactly the raw-number regression this avoids.
 */
function formatSeconds(value: number): string {
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs < 1) return `${sign}${Math.round(abs * 1000)}ms`; // sub-second (e.g. p95 latency)
  const s = Math.round(abs);
  if (s < 60) return `${sign}${s}s`;
  if (s < 3600) return `${sign}${Math.round(s / 60)}m`;
  if (s < 86400) return `${sign}${(s / 3600).toFixed(1)}h`;
  return `${sign}${(s / 86400).toFixed(1)}d`;
}

/**
 * Human-readable subject for a firing series, e.g.
 * `certificate "wildcard-tls" in namespace "tenant-acme"`.
 *
 * Returns null for cluster-wide rules so callers can fall back to the rule
 * name rather than rendering an empty parenthetical.
 */
export function describeSubject(
  rule: Pick<SloRule, 'subjectLabels'>,
  labels: Record<string, string>,
): string | null {
  const parts: string[] = [];
  for (const key of rule.subjectLabels) {
    // cert-manager (and any metric relabelled by a ServiceMonitor) may
    // expose the namespace as `exported_namespace`; accept either.
    const value = labels[key] ?? labels[`exported_${key}`];
    if (value) parts.push(`${SUBJECT_LABEL_NAMES[key] ?? key}=${value}`);
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

/** Friendlier names for the labels that show up in subject lines. */
const SUBJECT_LABEL_NAMES: Record<string, string> = {
  name: 'certificate',
  namespace: 'namespace',
  node: 'node',
  instance: 'target',
  job: 'job',
  pod: 'pod',
  kind: 'kind',
  hostname: 'host',
  result: 'result',
};

/**
 * Stable key for a firing series within a rule — the alert_state primary
 * key alongside rule_id. Order-independent of label-map iteration.
 */
export function subjectKey(
  rule: Pick<SloRule, 'subjectLabels'>,
  labels: Record<string, string>,
): string {
  return rule.subjectLabels
    .map((k) => `${k}=${labels[k] ?? labels[`exported_${k}`] ?? ''}`)
    .join(',');
}

/** Replaced by renderExpr with the transfer routes' service labels (transfer-routes.ts). */
export const EXCLUDED_SERVICES = '$EXCLUDED_SERVICES';

/** Replaced by renderExpr with the routes of tenants already reported down (reported-down.ts). */
export const REPORTED_DOWN_SERVICES = '$REPORTED_DOWN_SERVICES';

/**
 * HTTPS error ratio over `win`, less the 5xx of the routes of tenants already
 * reported down (reported-down.ts). Their failures leave the numerator AND the
 * denominator, so the rest of the traffic is judged on its own; a reported
 * tenant's requests that succeed still count as successes.
 *
 * The 5xx come from Traefik's ROUTER counter: per-service counters are kept
 * on each backend server, so the 503 a route answers with no ready backend —
 * exactly a down tenant's — is counted per router and nowhere per service.
 * `or vector(0)`: with nobody reported down the placeholder renders empty and
 * matches no series, and nothing is subtracted. clamp_min: the two counters
 * are aggregated from different scrapes (entrypoint and router series, each
 * summed per minute), so their difference can dip a hair below zero.
 */
function downTenant5xx(win: string, fn: 'rate' | 'increase'): string {
  return `(sum(${fn}(traefik_router_requests_total{service=~"${REPORTED_DOWN_SERVICES}",code=~"5.."}[${win}])) or vector(0))`;
}

function availabilityRatio(win: string): string {
  const down = downTenant5xx(win, 'rate');
  const errors = `clamp_min(sum(rate(traefik_entrypoint_requests_total{entrypoint="websecure",code=~"5.."}[${win}])) - ${down}, 0)`;
  const total = `(sum(rate(traefik_entrypoint_requests_total{entrypoint="websecure"}[${win}])) - ${down})`;
  return `(${errors} / ${total})`;
}

/** Requests in `win` less the reported-down tenants' failures — the volume floor's input. */
function judgedVolume(win: string): string {
  return `(sum(increase(traefik_entrypoint_requests_total{entrypoint="websecure"}[${win}])) - ${downTenant5xx(win, 'increase')})`;
}

/**
 * How far back a reported-down tenant stays left out: the rule's own window
 * plus two aggregation intervals, since the per-route counter is flushed once
 * a minute and so trails the entrypoint one.
 */
const AGGREGATION_LAG_S = 120;

/** The platform's own surfaces, less the routes whose duration is a transfer's. */
const PLATFORM_SURFACES = `service=~"(platform|mail)-.*",service!~"${EXCLUDED_SERVICES}"`;

// 99.5% availability SLO ⇒ error budget 0.5%. Burn-rate multipliers per
// the standard multiwindow guidance (14.4x fast / 6x slow).
//
// Burn-rate rules are ratios, so they need an absolute-volume floor or a
// near-idle window pages on noise: 1 failure out of 5 requests is 20%, which
// clears every burn-rate threshold there is. The floor below is per 5-minute
// window and deliberately low — high enough to skip a genuinely idle cluster,
// low enough that a real outage during quiet hours still fires.
/** Read by the mail-server memory card, which draws the rule's threshold. */
export const STALWART_MEMORY_RULE_ID = 'stalwart-memory-near-limit';

export const SLO_RULES: ReadonlyArray<SloRule> = [
  // ── Node memory / kernel OOM ─────────────
  // Sourced from cadvisor's container_oom_events_total (cgroup
  // memory.events) — deliberately NOT from kubelet SystemOOM events, whose
  // kmsg oomparser was observed permanently broken on a live node
  // ("/dev/kmsg: broken pipe → OOM events will not be reported"). The
  // node-health reconciler still records SystemOOM/Evicted *events* for
  // the per-pod detail view; these rules are the reliable alert path.
  {
    id: 'node-kernel-oom',
    name: 'Kernel OOM killer fired',
    description: 'The kernel global OOM killer fired on a node (root-cgroup oom event counter). The backstop layer behind kubelet eviction — normally means an unlimited allocation burst outran the 256Mi eviction threshold. Victims follow oom_score_adj, so tenants die first; check Monitoring → Node health for what was hit.',
    severity: 'warning',
    expr: 'sum by (node) (increase(container_oom_events_total{id="/"}[15m])) > $T',
    subjectLabels: ['node'],
    threshold: 0,
    forSeconds: 0,
    // A kernel OOM can be what took the node down: never held for its outage.
    reportsEvents: true,
  },
  {
    id: 'system-container-oom',
    name: 'SYSTEM container OOM-killed',
    description: 'A container in a platform/system namespace was OOM-killed. The tenant-first eviction design (platform-critical PriorityClass + eviction-hard) makes this abnormal — investigate immediately.',
    severity: 'critical',
    expr: 'sum by (namespace, pod, container) (increase(container_oom_events_total{namespace=~"platform|platform-system|platform-tenant-ops|mail|kube-system|flux-system|longhorn-system|cert-manager|cnpg-system"}[15m])) > $T',
    subjectLabels: ['namespace', 'pod', 'container'],
    threshold: 0,
    forSeconds: 0,
  },
  // ── CrowdSec LAPI liveness ──────────────────────────────────────────────
  // Ships together with `updateMaxFailure: -1` on the bouncer middleware and is
  // NOT optional alongside it. With -1 the bouncer keeps serving its cached
  // decisions when the LAPI is unreachable, which is what stops a CrowdSec
  // failure taking every hosted site to 403 — but it also makes that failure
  // completely silent. Frozen IP reputation looks exactly like working IP
  // reputation from the outside. This rule is the thing that makes it visible.
  //
  // Signal: cadvisor, because kube-state-metrics is not deployed. Verified
  // against live data — `absent` returns empty while the
  // container is running and 1 when it is not, so the rule is falsifiable in
  // both directions rather than merely plausible.
  //
  // forSeconds 300 rides out an ordinary restart. A cluster still on SQLite
  // runs ONE LAPI replica, so every rollout there has a short zero-container
  // gap that is not worth paging for. On Postgres the crowdsec-db reconciler
  // runs two, rolled with maxUnavailable 0, and `absent` fires only when both
  // are gone.
  {
    id: 'crowdsec-lapi-down',
    name: 'CrowdSec LAPI is not running',
    description: 'No CrowdSec LAPI container has been running for several minutes. The Traefik bouncer is configured never to block on an unreachable LAPI, so hosted sites keep serving — but IP reputation is FROZEN at its last known state: existing bans still apply, no new bans or community-blocklist updates arrive. Check the crowdsec namespace for a pod that is not running; a CreateContainerConfigError there means a Secret or ConfigMap it references is missing.',
    severity: 'critical',
    expr: 'absent(container_memory_working_set_bytes{namespace="crowdsec",container="crowdsec"}) > $T',
    subjectLabels: [],
    threshold: 0,
    forSeconds: 300,
    // absent() is 1 whenever this fires and never anything else.
    unit: 'presence',
  },
  {
    id: 'api-availability-fast-burn',
    name: 'API availability — high error rate',
    description: 'A large share of HTTPS requests are failing with 5xx errors right now (last 5 min; SLO target is under 0.5%). Something is broken. Find the failing routes and tenant workloads in Monitoring → SLOs, then check those apps'
      + ' logs and pods.',
    severity: 'critical',
    // Minimum-volume floor. This is a pure RATIO, so on a near-idle cluster a
    // single failure can clear any burn-rate threshold (1 of 5 = 20%).
    //
    // Sizing, honestly: the production incident was 8 failures
    // out of 27 requests, so this floor would NOT have suppressed it — nor
    // should it, those were real 504s. What silenced that alert is repairing
    // the route behind them (the tunnel anchor could not reach its backend at
    // all). The floor exists for the windows below it: production regularly
    // sees 12-14 request 5m windows overnight, where one failure reads as 7-8%
    // and pages CRITICAL on nothing.
    //
    // `and` gates on absolute volume while the ratio stays the returned value,
    // so the alert text still reports the real percentage.
    //
    // Tenants already reported down are left out of both (reported-down.ts):
    // in a production server outage the dead server's tenants answered 503 to
    // everything and this paged twice on top of their own "workloads down".
    expr: `(${availabilityRatio('5m')} > $T) and (${judgedVolume('5m')} >= 20)`,
    subjectLabels: [],
    threshold: 14.4 * 0.005,
    forSeconds: 300,
    unit: 'ratio',
    reportedDownWindowSeconds: 5 * 60 + AGGREGATION_LAG_S,
  },
  {
    id: 'api-availability-slow-burn',
    name: 'API availability — elevated error rate',
    description: 'HTTPS requests have been failing with 5xx errors above the acceptable rate over the last 6 hours (SLO target is under 0.5%). Find which routes/tenant workloads are erroring in Monitoring → SLOs and check those apps'
      + ' logs.',
    severity: 'warning',
    // Leaves out tenants reported down at any point in its 6 hours: after a
    // long outage their errors would otherwise trip it once they were back.
    expr: `${availabilityRatio('6h')} > $T`,
    subjectLabels: [],
    threshold: 6 * 0.005,
    forSeconds: 1800,
    unit: 'ratio',
    reportedDownWindowSeconds: 6 * 3600 + AGGREGATION_LAG_S,
  },
  // ── Platform-surface latency ────────────────────────────────────────────
  // REPLACES `api-latency-p95` (retired; migration 0109 drops its
  // override + alert_state rows). That rule was a p95 over the whole
  // `websecure` entrypoint against a 0.5s threshold, and it was wrong three
  // ways at once. Production fired it 23 times in 21 days, every one of them
  // noise:
  //
  //  1. NO VOLUME FLOOR. The availability rules above grew an
  //     `and increase(...) >= 20` floor for exactly this reason; the latency
  //     rule never got one. Production serves ~40 requests per 5-minute
  //     window, so p95 WAS THE SECOND-SLOWEST REQUEST — one extra slow
  //     request flipped the alert.
  //
  //  2. THE THRESHOLD WAS FINER THAN THE HISTOGRAM. Traefik's default buckets
  //     are 0.1/0.3/1.2/5, so 0.5s sits mid-way through a 900ms-wide bucket
  //     and nothing distinguishes 0.31s from 1.19s. The "Current value: 615ms"
  //     in the notification was linear interpolation, reproducible from the
  //     bucket counts alone (36 of 39 ≤0.3s, 39 ≤1.2s → 0.3 + 1.05/3 × 0.9).
  //     No request was ever measured at 615ms.
  //
  //  3. IT SCORED TENANT TRAFFIC AS A PLATFORM SLO. 103 of the 107 slow
  //     requests in the sampled hour were one tenant's Nextcloud DAV sync
  //     (PROPFIND from a desktop client on a ~155ms link) — the operator was
  //     paged, with `subjectLabels: []` so the alert could not even say whose
  //     app it was. Tenant-app latency belongs on the tenant health surface.
  //
  // The replacement is a RATIO WITH AN ABSOLUTE FLOOR — the same shape as the
  // availability burn-rate rules — over platform-owned services only.
  //
  // Why not a percentile scoped to platform services: measured on production
  // the platform's own surfaces see a MEDIAN OF 6 REQUESTS PER 30
  // MINUTES (p25 = 1). No percentile is meaningful on 6 samples, and a floor
  // large enough to make one meaningful would leave the SLO blind most of the
  // day. A count of slow requests is well-defined at any volume; the ratio
  // keeps it from firing on a busy cluster, the floor keeps it from firing on
  // an idle one, and the reported value is an exact measurement rather than an
  // interpolation between bucket edges.
  //
  // `le="1.2"` is deliberately a bucket edge that exists in BOTH Traefik's
  // default set and the wider set bootstrap now configures. A cluster that has
  // not yet run the 2026.9.18/0002 host-migration keeps evaluating this rule
  // correctly — picking an edge only the new set has (1, 2.5, …) would select
  // no series, sum to nothing, and leave the rule silently unable to fire.
  //
  // The transfer routes are left out (`$EXCLUDED_SERVICES`, transfer-routes.ts):
  // file uploads and downloads, JMAP's attachments and event stream, and
  // private workers' tunnels. Their requests last as long as the transfer, and
  // an event-stream or tunnel connection is open for minutes or more by design. Counted here, they fired this rule while the
  // rest of the platform answered quickly: on production the JMAP carve-out
  // alone cleared the 10-request floor, most of its "slow" requests over 10 s.
  {
    id: 'platform-latency-slow-share',
    name: 'Platform surfaces — slow requests',
    description: 'A sustained share of requests to the platform\'s own surfaces (admin panel, tenant panel, webmail, Stalwart admin) is taking over 1.2 seconds. This excludes tenant websites by design — a slow tenant app shows up on that tenant\'s health page, not here — and file and attachment transfers, webmail\'s live-update stream and private workers\' tunnel connections, which last as long as the transfer or the connection does. Check platform-api and the panel pods, then the database: the usual cause is the API waiting on Postgres.',
    severity: 'warning',
    // Both sides of every comparison come from the SAME metric family
    // (`_bucket`, le="1.2" vs le="+Inf"), never `_count` vs `_bucket`.
    //
    // Mixing them is wrong and was measured wrong on DEV: with the
    // per-service `_bucket` series freshly created by the scrape-config change
    // while `_count` had months of history, `sum(rate(_bucket{le="1.2"}[30m]))`
    // came out LARGER than `sum(rate(_count[30m]))` — rate() extrapolates a
    // young series across a window it does not span. The numerator went
    // NEGATIVE (-0.04) and the ratio evaluated to an empty vector, i.e. a rule
    // that cannot fire, reported as if it were simply healthy.
    //
    // le="+Inf" is the same counter as `_count` by definition, so nothing is
    // lost: the two series are born together, carry identical labels, and the
    // quotient is guaranteed to land in [0,1] no matter how new the series is.
    expr:
      `((1 - (sum(rate(traefik_service_request_duration_seconds_bucket{${PLATFORM_SURFACES},le="1.2"}[30m]))`
      + ` / sum(rate(traefik_service_request_duration_seconds_bucket{${PLATFORM_SURFACES},le="+Inf"}[30m])))) > $T)`
      + ` and ((sum(increase(traefik_service_request_duration_seconds_bucket{${PLATFORM_SURFACES},le="+Inf"}[30m]))`
      + ` - sum(increase(traefik_service_request_duration_seconds_bucket{${PLATFORM_SURFACES},le="1.2"}[30m]))) >= 10)`,
    subjectLabels: [],
    threshold: 0.05,
    forSeconds: 900,
    unit: 'ratio',
  },
  {
    // Replaced `cert-expiry` (a fixed 14 days left). The value is the share
    // of the certificate's renewal window still left — time to expiry over
    // cert-manager's own renewal lead — so the rule fits any CA lifetime:
    // 1 at the renewal point, 0.5 when half the window is gone (the
    // panels' "expiring", certificates/renewal-policy.ts), below 0 once
    // expired. A healthy certificate renews at 1 and never reaches $T.
    id: 'cert-renewal-overdue',
    name: 'Certificate renewal overdue',
    description: 'A cert-manager certificate has less than the threshold share of its renewal window left (0.5 = half the window gone without a renewal). Measured against its own lifetime.',
    severity: 'critical',
    expr: '((certmanager_certificate_expiration_timestamp_seconds - time())'
      + ' / (certmanager_certificate_expiration_timestamp_seconds - certmanager_certificate_renewal_timestamp_seconds)) < $T',
    subjectLabels: ['namespace', 'name'],
    threshold: 0.5,
    forSeconds: 3600,
    unit: 'ratio',
  },
  {
    id: 'cert-not-ready',
    name: 'Certificate not Ready',
    description: 'A cert-manager certificate reports Ready=False.',
    severity: 'warning',
    expr: 'certmanager_certificate_ready_status{condition="False"} > $T',
    subjectLabels: ['namespace', 'name'],
    threshold: 0,
    forSeconds: 1800,
  },
  {
    id: 'longhorn-headroom',
    name: 'Longhorn storage headroom',
    description: 'A node\'s Longhorn data disk usage ratio exceeds the threshold.',
    severity: 'warning',
    expr: 'max by (node) (longhorn_node_storage_usage_bytes / longhorn_node_storage_capacity_bytes) > $T',
    subjectLabels: ['node'],
    threshold: 0.8,
    forSeconds: 900,
    unit: 'ratio',
  },
  {
    id: 'longhorn-headroom-critical',
    name: 'Longhorn storage headroom — critical',
    description: 'A node\'s Longhorn data disk usage ratio exceeds the critical threshold.',
    severity: 'critical',
    expr: 'max by (node) (longhorn_node_storage_usage_bytes / longhorn_node_storage_capacity_bytes) > $T',
    subjectLabels: ['node'],
    threshold: 0.9,
    forSeconds: 900,
    unit: 'ratio',
  },
  {
    id: 'node-memory',
    name: 'Node memory pressure',
    description: 'Node working-set memory ratio (cadvisor root cgroup) exceeds the threshold.',
    severity: 'warning',
    expr: 'max by (node) (container_memory_working_set_bytes{id="/"} / on (node) machine_memory_bytes) > $T',
    subjectLabels: ['node'],
    threshold: 0.9,
    forSeconds: 600,
    unit: 'ratio',
  },
  {
    id: 'node-memory-critical',
    name: 'Node memory pressure — critical',
    description: 'Node working-set memory ratio exceeds the critical threshold.',
    severity: 'critical',
    expr: 'max by (node) (container_memory_working_set_bytes{id="/"} / on (node) machine_memory_bytes) > $T',
    subjectLabels: ['node'],
    threshold: 0.95,
    forSeconds: 600,
    unit: 'ratio',
  },
  // Node CPU utilisation — reads the root-cgroup CPU counter + machine_cpu_cores
  // that are ALREADY scraped (cadvisor allowlist) but were previously unused.
  // Zero new scrape cost. Longer forSeconds than memory: short CPU spikes are
  // normal, so alert only on SUSTAINED saturation.
  {
    id: 'node-cpu',
    name: 'Node CPU saturation',
    description: 'Node CPU utilisation ratio (root cgroup rate ÷ machine cores) has been sustained above the threshold.',
    severity: 'warning',
    expr: 'max by (node) (rate(container_cpu_usage_seconds_total{id="/"}[5m]) / on (node) machine_cpu_cores) > $T',
    subjectLabels: ['node'],
    threshold: 0.85,
    forSeconds: 900,
    unit: 'ratio',
  },
  {
    id: 'node-cpu-critical',
    name: 'Node CPU saturation — critical',
    description: 'Node CPU utilisation ratio has been sustained above the critical threshold.',
    severity: 'critical',
    expr: 'max by (node) (rate(container_cpu_usage_seconds_total{id="/"}[5m]) / on (node) machine_cpu_cores) > $T',
    subjectLabels: ['node'],
    threshold: 0.95,
    forSeconds: 900,
    unit: 'ratio',
  },
  {
    id: 'cnpg-down',
    name: 'system-db instance down',
    description: 'A CNPG postgres exporter target is not up.',
    severity: 'critical',
    expr: 'up{job="cnpg"} <= $T',
    subjectLabels: ['instance', 'job'],
    threshold: 0,
    forSeconds: 300,
  },
  {
    id: 'cnpg-replication-lag',
    name: 'system-db replication lag',
    description: 'CNPG streaming replication lag (seconds) exceeds the threshold.',
    severity: 'warning',
    expr: 'max by (namespace, pod) (cnpg_pg_replication_lag) > $T',
    subjectLabels: ['namespace', 'pod'],
    threshold: 30,
    forSeconds: 600,
    unit: 'seconds',
  },
  // ── Platform-migration registry(added after the incident) ──
  // The registry halts on the first failing migration so nothing runs on a
  // broken base — correct, and previously silent. Migration 0009 403'd on
  // DEV, then STAGING, then production, and every tier rolled it out without
  // a word; it surfaced days later as a wildcard certificate stuck "Issuing"
  // because the ClusterIssuer it referenced was never created.
  {
    id: 'platform-migration-failed',
    name: 'Platform migration FAILED',
    description: 'A platform-migration threw on the last run and the registry HALTED — no later migration has been applied. The cluster is running new code against an unconverged base. The alert names the failing migration; the reason is in the platform-api log.',
    severity: 'critical',
    expr: 'max by (id) (platform_migration_failed) > $T',
    subjectLabels: ['id'],
    threshold: 0,
    forSeconds: 0,
  },
  {
    id: 'ingress-router-down',
    name: 'Panel hostname has no ingress router',
    description:
      'A panel hostname reaches Traefik but matches NO router, so real users get a bare 404 while pods, certs and Flux all look healthy. The usual cause is Traefik failing to download its plugins at startup, which disables the whole plugin subsystem and drops every router whose middleware is a plugin. The traefik-plugin-guard CronJob recycles the pod automatically; this alert fires if that has not restored routing.',
    severity: 'critical',
    // COUNT of series whose value is exactly 0, not `min <= $T`: the gauge
    // reports -1 when the probe itself could not run, and any `<=` form would
    // page on that. A collector outage is not a user-visible outage.
    expr: 'count by (host) (platform_ingress_router_up == 0) > $T',
    subjectLabels: ['host'],
    threshold: 0,
    // `count by (host)` yields one series per affected host, each valued 1 —
    // the host is the information, the number never is.
    unit: 'presence',
    // Two minutes: long enough that a single Traefik roll (or the plugin-guard
    // recycling a pod) does not page, short enough that a real outage is not
    // sitting unreported.
    forSeconds: 120,
  },
  {
    id: 'platform-migrations-pending',
    name: 'Platform migrations not converged',
    description: 'Platform-migrations have been pending for longer than a deploy takes. Either the registry halted on a failure (see platform-migration-failed) or it never ran — the escape hatch is set, or the advisory lock is stuck.',
    severity: 'warning',
    expr: 'max(platform_migrations_pending) > $T',
    subjectLabels: [],
    threshold: 0,
    forSeconds: 900,
  },
  {
    id: 'flux-reconcile-errors',
    name: 'Flux resources not ready',
    description: 'One or more Flux resources (Kustomization / GitRepository / OCIRepository) have been Ready=False for 15m+.',
    severity: 'warning',
    // Platform-side gauge, NOT controller_runtime_reconcile_errors_total:
    // Flux handles build/apply failures via status conditions + requeue
    // (never a returned reconciler error), so that counter stays 0 through
    // real failures — proven live on staging with an 82-retry
    // failing Kustomization — and v2.1+ exposes no per-resource failure
    // metric. max by (kind) dedupes the per-replica export; clamp_min
    // folds the -1 "probe failed" sentinel to 0 so a collector outage
    // cannot false-fire.
    expr: 'max by (kind) (clamp_min(platform_flux_unready_resources, 0)) > $T',
    subjectLabels: ['kind'],
    threshold: 0,
    forSeconds: 900,
  },
  {
    id: 'scrape-target-down',
    name: 'Scrape target down',
    description: 'At least one scrape job has a down target.',
    severity: 'warning',
    expr: 'up <= $T',
    subjectLabels: ['instance', 'job'],
    threshold: 0,
    forSeconds: 600,
  },
  {
    id: 'acme-order-rate',
    name: 'ACME renewal activity',
    // The LE-order-storm canary (#43).
    description: 'The platform requested or forced certificate renewals in the last hour. The healthy steady state is zero: a non-zero count means certificates are being re-ordered in a loop, which burns the rate limits at the certificate authority.',
    severity: 'warning',
    expr: 'sum by (result) (increase(platform_acme_renewals_total{result=~"fired|forced|error"}[1h])) > $T',
    subjectLabels: ['result'],
    threshold: 3,
    forSeconds: 0,
  },
  {
    id: 'stalwart-acme-queue',
    name: 'Stalwart AcmeRenewal queue depth',
    description: 'Pending/retrying AcmeRenewal tasks piling up in Stalwart (the 97-task storm shape).',
    severity: 'warning',
    expr: 'max(platform_stalwart_acme_task_queue_depth) > $T',
    subjectLabels: [],
    threshold: 15,
    forSeconds: 600,
  },
  // ── Mail operation (mail-health-collector + mail-stats gauges) ──────────
  // These read FIRST-PARTY platform-api gauges (published on the already-
  // scraped :9090 /metrics), so no Stalwart scrape job / port change is
  // needed. Each gauge is absent when mail is not deployed, so the rule
  // sees an empty vector and never false-fires on a mail-less cluster.
  {
    id: 'mail-server-down',
    name: 'Mail server unreachable',
    description: 'The Stalwart JMAP mgmt endpoint has been unreachable (platform_mail_server_up==0) — inbound/outbound mail and webmail are affected.',
    severity: 'critical',
    // count(==0) so an absent series (mail not deployed) yields 0, not a fire.
    expr: '(count(platform_mail_server_up == 0) or vector(0)) > $T',
    subjectLabels: [],
    threshold: 0,
    forSeconds: 300,
  },
  // Stalwart's process memory against its own container limit. Its heap grows
  // over days (production OOM kills came 6-10 days apart, ADR-046), and a kill
  // drops every mail connection until it restarts.
  //
  // Reads the cgroup's anonymous memory (rss), not the working set: RocksDB's
  // page cache is charged to the same cgroup and holds the working set near
  // the limit even when the heap is small, and the kernel reclaims page cache
  // before it kills anything. Both series are kept for the Stalwart container
  // only (read-driven-relabel.yaml), so the rule is empty without mail.
  //
  // `on (id, pod)` pairs each container instance with its own limit: after a
  // restart the old instance's series linger until they go stale, and
  // matching on the pod alone would then be many-to-many. `pod` must be in
  // the list too: a one-to-one match keeps only the labels it matches on, and
  // without `pod` the `max by (pod)` would have nothing to group by and the
  // alert could not name the pod (seen on DEV, where it returned `{}`).
  {
    id: STALWART_MEMORY_RULE_ID,
    name: 'Mail server memory near its limit',
    description: 'Stalwart\'s process memory has stayed above this share of its container memory limit. At the limit the kernel OOM-kills it, which drops every IMAP, POP3 and SMTP connection until it restarts. Its memory grows slowly over days, so this usually fires days ahead of a kill. Email → Settings shows the last 7 days. A restart at a quiet hour resets it; a higher limit in the Stalwart Deployment buys more time.',
    severity: 'warning',
    expr: 'max by (pod) (container_memory_rss{namespace="mail",container="stalwart"} / on (id, pod) (container_spec_memory_limit_bytes{namespace="mail",container="stalwart"} > 0)) > $T',
    subjectLabels: ['pod'],
    threshold: 0.85,
    forSeconds: 900,
    unit: 'ratio',
  },
  {
    id: 'mail-queue-backlog',
    name: 'Platform mail queue backlog',
    description: 'The platform\'s OWN outbound mail is piling up (platform_mail_platform_origin_queue_depth) — delivery is stalled. Tenant-sent mail is deliberately excluded: any tenant can mail a non-existent recipient, Stalwart holds those through a 24h retry cycle, and that is not something a platform admin can act on.',
    severity: 'warning',
    // Reads the PLATFORM-ORIGIN series, not total depth.
    //
    // Total depth conflated two different problems with two different
    // audiences — the previous description said so itself ("delivery is
    // stalled or a tenant is flooding") — so a tenant typo-ing recipients
    // could page the operator. Total depth is still published for the Mail
    // Operations page; it just no longer drives this alert.
    //
    // >= 0 filter drops the -1 "probe failed"/"origin unknown" sentinel so a
    // down server (already covered by mail-server-down) cannot double-fire,
    // and an unreadable queue is never mistaken for a quiet one.
    expr: 'max(platform_mail_platform_origin_queue_depth >= 0) > $T',
    subjectLabels: [],
    // 25, not 500: this counts only mail the platform sent, and the platform
    // does not send in volume. A number that small would have been absurd
    // against total depth and is the right order of magnitude here.
    threshold: 25,
    forSeconds: 900,
  },
  {
    id: 'mail-drift-unrepaired',
    name: 'Mail drift left unrepaired',
    // Why this rule exists: detection and the repair button already existed,
    // but nothing escalated — a drift once sat unrepaired for three days while
    // the mail health card stayed green and every message to that address
    // bounced. Keep that history HERE; the description below is read by an
    // operator in a notification, not by a reviewer.
    description: 'A mailbox or domain the platform has on record is missing from the mail server, and has stayed missing past the threshold (hours). Mail sent to that address bounces until it is repaired. Repair it under Email in the admin panel.',
    severity: 'warning',
    // >= 0 drops the -1 sentinel, which covers BOTH "no unresolved drift" and
    // "could not read the table" — neither is a backlog, and a failed probe
    // must not be read as a clean one.
    expr: 'max(platform_mail_drift_unresolved_age_hours >= 0) > $T',
    subjectLabels: [],
    // 24h: long enough that the 5-minute self-heal and an operator's normal
    // working day both get a chance first, short enough that three days is
    // impossible.
    threshold: 24,
    forSeconds: 600,
  },
  {
    id: 'mail-cert-expiry',
    name: 'Mail TLS certificate expiring',
    description: 'The served mail TLS certificate expires within the threshold window (seconds). Reads the platform-served-cert gauge (mail TLS is issued outside cert-manager), which cert-renewal-overdue does not cover.',
    severity: 'critical',
    // `>= 0` filter drops the -1 "probe inconclusive" sentinel; the
    // self-signed bootstrap cert reports a year-4096 expiry so it never
    // trips this rule (it has its own mail-cert-self-signed rule).
    expr: 'min by (hostname) (platform_mail_tls_cert_expiry_seconds >= 0) < $T',
    subjectLabels: ['hostname'],
    threshold: 14 * 86400,
    forSeconds: 3600,
    unit: 'seconds',
  },
  {
    id: 'mail-cert-self-signed',
    name: 'Mail TLS certificate self-signed',
    description: 'The served mail TLS certificate is still the rcgen self-signed bootstrap cert — ACME issuance never completed, so external servers reject the TLS.',
    severity: 'warning',
    expr: 'max by (hostname) (platform_mail_tls_cert_self_signed) > $T',
    subjectLabels: ['hostname'],
    threshold: 0,
    forSeconds: 1800,
  },
];

/** Synthetic rule id used by the evaluator when vmsingle is unreachable. */
export const MONITORING_UNREACHABLE_RULE_ID = 'monitoring-unreachable';

export function ruleById(id: string): SloRule | undefined {
  return SLO_RULES.find((r) => r.id === id);
}

/**
 * Substitute the effective threshold and the excluded services into the
 * expression. With no services known the placeholder renders empty, and
 * `service!~""` excludes nothing: the rule then counts every route, as it did
 * before the exclusion existed, rather than going blind. The reported-down
 * placeholder renders empty the same way, and `service=~""` then selects no
 * route to subtract.
 */
export function renderExpr(
  rule: SloRule,
  thresholdOverride: number | null | undefined,
  excludedServices: readonly string[] = [],
  reportedDownServices: readonly string[] = [],
): string {
  const t = thresholdOverride ?? rule.threshold;
  // Function replacements: a replacement STRING would read `$&`, `$$`… in it.
  const services = excludedServices.join('|');
  const down = reportedDownServices.join('|');
  return rule.expr
    .replaceAll(EXCLUDED_SERVICES, () => services)
    .replaceAll(REPORTED_DOWN_SERVICES, () => down)
    .replaceAll('$T', () => String(t));
}
