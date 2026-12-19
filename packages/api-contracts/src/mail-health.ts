import { z } from 'zod';
import { mailPortExposureModeEnum } from './mail-placement.js';
import { outboundMailPortSchema, outboundMailPortStatusSchema } from './outbound-mail.js';
import { standbyCopierFailureSchema } from './mail-standby-reports.js';

/**
 * GET /admin/mail/health
 *
 * Real, verified mail-server health. Replaces the cosmetic "Mail Server
 * Status" tile that just echoed the operator's intent (placement +
 * port-exposure settings) without ever talking to the cluster. The
 * 2026-05-14 streamline made this an actual probe set.
 *
 * Each component reports `healthy: boolean` independently — the
 * top-level `healthy` is the AND of all components. Operator UI
 * (Phase-5 banner drill-down) renders the components in order:
 *
 *   pod        — does the Stalwart pod exist + is its `stalwart`
 *                container ready? Returns node name + phase. This
 *                catches CrashLoopBackOff, ImagePullBackOff, restore-
 *                state initContainer hangs, etc.
 *
 *   jmap       — does Stalwart actually answer JMAP? We call
 *                `Server/get` and report the response time + version.
 *                Catches "pod ready but RocksDB lock failed" and
 *                similar split-brain shapes.
 *
 *   rocksdb    — exec `stalwart -e check` inside the pod (or
 *                equivalent open-only validation). Catches DataStore
 *                corruption while pod and JMAP are both green. SHIPS
 *                as null/`not_implemented` in Phase 3a; populated in
 *                Phase 3b once the read-only check helper is wired
 *                into the Stalwart pod's command surface.
 *
 *   cert       — TLS cert serving on each mail port: validity window,
 *                issuer, days-until-expiry. SHIPS as null in Phase 3a;
 *                Phase 3b reuses the existing ssl-status cache.
 *
 *   tcp        — TCP reach (from the platform-api pod, which is on a
 *                different node) on every mail port. SHIPS as null in
 *                Phase 3a; Phase 3b implements with node-mode-aware
 *                target selection (Service VIP in allServerNodes mode,
 *                hostPort in thisNodeOnly mode).
 *
 * Backend caches the full response for `cachedFor` seconds (default
 * 30s). UI must NOT poll faster than the cache window — instead use
 * an explicit `?refresh=1` query param when the operator clicks
 * "Re-check now".
 */

const componentStatusSchema = z.object({
  healthy: z.boolean(),
  error: z.string().nullable(),
});

export const mailHealthPodComponentSchema = componentStatusSchema.extend({
  podName: z.string().nullable(),
  node: z.string().nullable(),
  phase: z.enum(['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown']).nullable(),
  containerReady: z.boolean().nullable(),
  restartCount: z.number().int().nonnegative().nullable(),
  initContainerStatus: z.string().nullable(),
});

export const mailHealthJmapComponentSchema = componentStatusSchema.extend({
  durationMs: z.number().int().nonnegative().nullable(),
  serverName: z.string().nullable(),
  serverVersion: z.string().nullable(),
});

/**
 * Status enum shared by the optional Phase-3b probes (rocksdb / cert / tcp):
 *   `ok`              — probe ran AND result was good
 *   `fail`            — probe ran AND result was bad (see `error`)
 *   `not_implemented` — probe didn't run on this platform/build
 */
export const optionalProbeStatusSchema = z.enum(['ok', 'fail', 'not_implemented']);

export const mailHealthRocksdbComponentSchema = componentStatusSchema.extend({
  status: optionalProbeStatusSchema,
  /** RocksDB CURRENT sentinel file exists in /var/lib/stalwart/data. */
  currentFile: z.boolean().nullable(),
  /** RocksDB LOCK file exists (only present while DB is open). */
  lockFile: z.boolean().nullable(),
});

export const mailHealthCertPortSchema = z.object({
  port: z.number().int(),
  protocol: z.enum(['smtps', 'submission', 'imaps', 'imap', 'pop3s', 'managesieve', 'smtp']),
  daysUntilExpiry: z.number().int().nullable(),
  issuer: z.string().nullable(),
  error: z.string().nullable(),
});

export const mailHealthCertComponentSchema = componentStatusSchema.extend({
  status: optionalProbeStatusSchema,
  ports: z.array(mailHealthCertPortSchema),
});

export const mailHealthTcpPortSchema = z.object({
  port: z.number().int(),
  reachable: z.boolean(),
  latencyMs: z.number().int().nullable(),
  error: z.string().nullable(),
});

export const mailHealthTcpComponentSchema = componentStatusSchema.extend({
  status: optionalProbeStatusSchema,
  ports: z.array(mailHealthTcpPortSchema),
});

// ── Mail endpoints — WHICH node addresses must answer on the public mail
// ports, derived from the mail config (placement + port-exposure mode).
//
// Every per-node / per-address check (forward DNS, AAAA, PTR, DNSBL, port
// exposure) runs against this set and nothing else. A node that is neither a
// mail endpoint nor a placement slot does not appear here at all; a placement
// slot that does not publish the mail ports right now (a cold standby) is
// listed under `untested` with the reason, never as a failure.

export const mailPlacementRoleSchema = z.enum(['primary', 'secondary', 'tertiary']);
export type MailPlacementRole = z.infer<typeof mailPlacementRoleSchema>;

export const mailEndpointFamilySchema = z.enum(['ipv4', 'ipv6']);
export type MailEndpointFamily = z.infer<typeof mailEndpointFamilySchema>;

/**
 * How a node publishes the mail ports:
 *   `hostPort` — the active node: Stalwart's own hostPort (CNI portmap), every mode.
 *   `haproxy`  — a non-active node running the stalwart-haproxy DaemonSet
 *                (assignedMailNodes / allServerNodes modes only).
 */
export const mailEndpointExposureSchema = z.enum(['hostPort', 'haproxy']);
export type MailEndpointExposure = z.infer<typeof mailEndpointExposureSchema>;

export const mailEndpointAddressSchema = z.object({
  address: z.string(),
  family: mailEndpointFamilySchema,
  /** Kubernetes Node address type the address was taken from. */
  source: z.enum(['ExternalIP', 'InternalIP']),
});
export type MailEndpointAddress = z.infer<typeof mailEndpointAddressSchema>;

export const mailEndpointNodeSchema = z.object({
  node: z.string(),
  /** Placement slots this node holds (empty for e.g. an allServerNodes server that is in no slot). */
  roles: z.array(mailPlacementRoleSchema),
  /** True for the node the Stalwart pod runs on (or is expected to run on). */
  active: z.boolean(),
  exposure: mailEndpointExposureSchema,
  /** At most one address per family. Empty = the node publishes ports but reports no usable address. */
  addresses: z.array(mailEndpointAddressSchema),
});
export type MailEndpointNode = z.infer<typeof mailEndpointNodeSchema>;

export const mailUntestedNodeSchema = z.object({
  node: z.string(),
  roles: z.array(mailPlacementRoleSchema),
  /**
   * `standby`        — a placement slot that does not publish the mail ports
   *                    under the current mode (cold failover target).
   * `not_in_cluster` — a placement slot naming a node the cluster does not have.
   */
  reason: z.enum(['standby', 'not_in_cluster']),
  detail: z.string(),
});
export type MailUntestedNode = z.infer<typeof mailUntestedNodeSchema>;

export const mailEndpointSetSchema = z.object({
  mode: mailPortExposureModeEnum,
  activeNode: z.string().nullable(),
  /** Where `activeNode` came from — the live Stalwart pod wins over the stored settings. */
  activeNodeSource: z.enum(['pod', 'settings', 'primary', 'sole_node']).nullable(),
  /** Public mail ports every endpoint publishes. */
  ports: z.array(z.number().int()),
  endpoints: z.array(mailEndpointNodeSchema),
  untested: z.array(mailUntestedNodeSchema),
});
export type MailEndpointSet = z.infer<typeof mailEndpointSetSchema>;

/**
 * Per-endpoint port exposure: is the thing that publishes the mail ports on
 * each endpoint node actually there and Ready? Read from the cluster (the
 * Stalwart pod's hostPorts on the active node, the stalwart-haproxy pod on the
 * others) — no connection is opened to a public address, so the probe can
 * never trip Stalwart's auto-ban against a cluster source.
 */
export const mailHealthExposurePortSchema = z.object({
  port: z.number().int(),
  published: z.boolean(),
});

export const mailHealthExposureNodeSchema = z.object({
  node: z.string(),
  exposure: mailEndpointExposureSchema,
  /** The publishing pod (Stalwart or haproxy) on this node is Ready. */
  ready: z.boolean(),
  ports: z.array(mailHealthExposurePortSchema),
  error: z.string().nullable(),
});

export const mailHealthExposureComponentSchema = componentStatusSchema.extend({
  status: optionalProbeStatusSchema,
  nodes: z.array(mailHealthExposureNodeSchema),
});
export type MailHealthExposureComponent = z.infer<typeof mailHealthExposureComponentSchema>;
export type MailHealthExposureNode = z.infer<typeof mailHealthExposureNodeSchema>;

/**
 * Standby copies of the mail store. Every node labelled for mail standby keeps
 * a complete copy, refreshed every few minutes; a long sync (a big import, or
 * the mail store rewriting its files) keeps the previous complete copy until it
 * finishes, so the copy ages. A failover restores the fresher of that copy and
 * the newest backup snapshot, so an old copy means mail received since it would
 * be lost (unless the backup is newer). The component fails when a copy is
 * older than the target age (`FAST_PATH_MAX_AGE_SECONDS`, 30 min by default)
 * or a standby never finished one — except a node still making its first copy
 * since it became a standby, which is preparing (`firstCopySince`).
 * `not_implemented` when no node is labelled for standby.
 */
export const mailHealthStandbyNodeSchema = z.object({
  node: z.string(),
  /**
   * How old the data in this node's newest complete copy is: since its sync
   * STARTED (the copy holds the mail as of then). Null = it never finished one.
   */
  ageSeconds: z.number().int().nonnegative().nullable(),
  /** How long that copy's sync took. */
  durationSeconds: z.number().nonnegative().nullable(),
  sizeBytes: z.number().nonnegative().nullable(),
  /** The copy is younger than the target age. */
  fresh: z.boolean(),
  /**
   * Set while the node is making its FIRST copy as a standby: when it became
   * one (a standby move labels a new node). It is then preparing, not failing,
   * for up to six hours. Absent from an older backend.
   */
  firstCopySince: z.string().nullable().optional(),
  /**
   * Where that first copy stands: `preparing` (not failing), `not_running` (its
   * copier is not running ten minutes on) or `overdue` (not finished after six
   * hours) — both fail. Null when the node is not on its first copy.
   */
  firstCopy: z.enum(['preparing', 'not_running', 'overdue']).nullable().optional(),
  /**
   * Why the copy is not being refreshed: the copier's passes that failed since
   * its newest complete copy (or since a first copy began). Null when the latest
   * pass succeeded. Absent from an older backend.
   */
  lastFailure: standbyCopierFailureSchema.nullable().optional(),
});

export const mailHealthStandbyComponentSchema = componentStatusSchema.extend({
  status: optionalProbeStatusSchema,
  /** The target age the copies were judged against (FAST_PATH_MAX_AGE_SECONDS). */
  maxAgeSeconds: z.number().int().positive(),
  nodes: z.array(mailHealthStandbyNodeSchema),
});
export type MailHealthStandbyComponent = z.infer<typeof mailHealthStandbyComponentSchema>;
export type MailHealthStandbyNode = z.infer<typeof mailHealthStandbyNodeSchema>;

/**
 * Disk headroom on the mail nodes. The mail store's database periodically
 * rewrites its message files and deletes the old ones only when the rewrite
 * finishes, so for a while a node holds up to twice the store. A node needs
 * free space at least the size of its mail data, or a rewrite can fill the
 * disk. Checked on the active node and on every standby node.
 * `not_implemented` when no node reported both numbers.
 */
export const mailHealthStorageNodeSchema = z.object({
  node: z.string(),
  role: z.enum(['active', 'standby']),
  freeBytes: z.number().nonnegative().nullable(),
  /**
   * The mail data the node must have room for: measured live on the active
   * node; on a standby, the larger of its last complete copy and the active
   * node's live data (what its next sync receives).
   */
  mailBytes: z.number().nonnegative().nullable(),
  /** Free space ≥ the mail data. Null when either number is unknown. */
  enough: z.boolean().nullable(),
});

export const mailHealthStorageComponentSchema = componentStatusSchema.extend({
  status: optionalProbeStatusSchema,
  nodes: z.array(mailHealthStorageNodeSchema),
});
export type MailHealthStorageComponent = z.infer<typeof mailHealthStorageComponentSchema>;
export type MailHealthStorageNode = z.infer<typeof mailHealthStorageNodeSchema>;

/**
 * Outbound delivery from the mail nodes (outbound-mail.ts). The mail server
 * delivers to other mail servers on port 25, from whichever node it runs on, so
 * every node mail placement names — primary, secondary, tertiary — must be able
 * to open it, or mail stops going out the moment the server runs there. Fails
 * when that port is blocked on any of them; a node whose probe has not
 * reported, or reported too long ago, is shown as unknown and does not fail it.
 * 465 and 587 are listed for information (apps submit on them; node health
 * judges those). `not_implemented` when no mail node has reported a check.
 */
export const mailHealthOutboundNodeSchema = z.object({
  node: z.string(),
  /** Its place in mail placement; `active` = the mail server runs on a node placement does not name. */
  role: z.enum(['primary', 'secondary', 'tertiary', 'active']),
  /** The mail server runs here now. */
  active: z.boolean(),
  /** When its probe last checked; null = no check reported. */
  checkedAt: z.string().datetime().nullable(),
  stale: z.boolean(),
  ports: z.array(outboundMailPortSchema),
  /** The delivery port as judged: unknown when unchecked or stale. */
  delivery: outboundMailPortStatusSchema,
});

export const mailHealthOutboundComponentSchema = componentStatusSchema.extend({
  status: optionalProbeStatusSchema,
  deliveryPort: z.number().int(),
  nodes: z.array(mailHealthOutboundNodeSchema),
});
export type MailHealthOutboundComponent = z.infer<typeof mailHealthOutboundComponentSchema>;
export type MailHealthOutboundNode = z.infer<typeof mailHealthOutboundNodeSchema>;

// ── Deliverability sub-probes (forward DNS, reverse DNS / FCrDNS, DNSBL,
// cert SAN match, SMTP banner). These hit *external* infrastructure
// (recursor + DNSBL providers) so they are inherently slower and
// noisier than the cluster-internal probes above. Each sub-probe carries
// the full advice payload — severity, expected vs actual, and a
// remediation string the operator can act on — because the UI surfaces
// them in a drill-down modal with per-row guidance.
//
// severity meanings:
//   `ok`        — assertion held; no action needed
//   `warning`   — assertion partially held or returned soft-fail; deliverability
//                 may degrade for some recipients (e.g. listed on a single
//                 mid-trust DNSBL)
//   `fail`      — assertion failed; mail flow likely broken or rejected
//                 (e.g. PTR doesn't match HELO, listed on Spamhaus ZEN)
//   `advisory`  — informational only; not factored into top-level `healthy`
//   `skipped`   — probe couldn't run (no hostname configured, no resolver,
//                 etc.); shown in modal but doesn't count against the
//                 deliverability rollup

export const deliverabilityProbeSeveritySchema = z.enum(['ok', 'warning', 'fail', 'advisory', 'skipped']);
export type DeliverabilityProbeSeverity = z.infer<typeof deliverabilityProbeSeveritySchema>;

const deliverabilityProbeBaseSchema = z.object({
  severity: deliverabilityProbeSeveritySchema,
  /** What the probe asserts (short imperative, e.g. "mail hostname has a PTR"). */
  assertion: z.string(),
  /** What was actually observed (free text). */
  actual: z.string().nullable(),
  /** What was expected (free text). */
  expected: z.string().nullable(),
  /** Operator-facing remediation steps when severity != 'ok'. */
  remediation: z.string().nullable(),
});

export const mailHealthForwardDnsProbeSchema = deliverabilityProbeBaseSchema.extend({
  hostname: z.string(),
  resolvedIps: z.array(z.string()),
  expectedIps: z.array(z.string()),
  missingIps: z.array(z.string()),
  extraIps: z.array(z.string()),
});
export type MailHealthForwardDnsProbe = z.infer<typeof mailHealthForwardDnsProbeSchema>;

/**
 * AAAA coverage for the mail hostname on a DUAL-STACK cluster.
 *
 * A cluster bootstrapped with `--dual-stack` accepts SMTP/IMAP over IPv6 on
 * every mail node, but a v6-only client can only find it if `mail.<apex>`
 * publishes AAAA. Missing AAAA is not a fault in the cluster — everything works
 * over IPv4 — which is exactly why it goes unnoticed: the operator asked for
 * IPv6, the platform delivers it, and no client ever uses it. Hence `warning`,
 * never `fail`.
 *
 * On a single-stack cluster this probe is `skipped`: there is no v6 to publish.
 */
export const mailHealthIpv6DnsProbeSchema = deliverabilityProbeBaseSchema.extend({
  hostname: z.string(),
  /** AAAA records currently published for the mail hostname. */
  resolvedIpv6: z.array(z.string()),
  /** Global IPv6 addresses of the nodes that serve mail. Empty = single-stack. */
  expectedIpv6: z.array(z.string()),
  /** Node IPv6 addresses with no matching AAAA record. */
  missingIpv6: z.array(z.string()),
  /** Published AAAA records that are not a mail-serving node. */
  extraIpv6: z.array(z.string()),
  /** True when the cluster itself serves IPv6 (i.e. the probe is meaningful). */
  clusterIsDualStack: z.boolean(),
});
export type MailHealthIpv6DnsProbe = z.infer<typeof mailHealthIpv6DnsProbeSchema>;

export const mailHealthReverseDnsProbeSchema = deliverabilityProbeBaseSchema.extend({
  ip: z.string(),
  /** Mail endpoint node that owns `ip`. Optional — older backends omit it. */
  node: z.string().nullable().optional(),
  family: mailEndpointFamilySchema.optional(),
  ptrRecords: z.array(z.string()),
  expectedPtr: z.string(),
  fcrdnsOk: z.boolean(),
});
export type MailHealthReverseDnsProbe = z.infer<typeof mailHealthReverseDnsProbeSchema>;

export const mailHealthBlocklistProbeSchema = deliverabilityProbeBaseSchema.extend({
  ip: z.string(),
  /** Mail endpoint node that owns `ip`. Optional — older backends omit it. */
  node: z.string().nullable().optional(),
  family: mailEndpointFamilySchema.optional(),
  /** Short label, e.g. "Spamhaus ZEN". */
  list: z.string(),
  /** DNS zone queried, e.g. "zen.spamhaus.org". */
  zone: z.string(),
  listed: z.boolean(),
  /** Listing reason from TXT record if available. */
  reasonTxt: z.string().nullable(),
  /** Provider URL for removal/lookup. */
  lookupUrl: z.string().nullable(),
});
export type MailHealthBlocklistProbe = z.infer<typeof mailHealthBlocklistProbeSchema>;

export const mailHealthCertSanProbeSchema = deliverabilityProbeBaseSchema.extend({
  hostname: z.string(),
  /** SAN DNS names extracted from the served certificate. */
  sanDnsNames: z.array(z.string()),
  /** True if hostname matched a SAN entry (exact or wildcard). */
  matched: z.boolean(),
});
export type MailHealthCertSanProbe = z.infer<typeof mailHealthCertSanProbeSchema>;

export const mailHealthSmtpBannerProbeSchema = deliverabilityProbeBaseSchema.extend({
  hostname: z.string(),
  /** Hostname advertised in the 220 banner. */
  bannerHostname: z.string().nullable(),
  /** Hostname advertised in the first EHLO 250 line. */
  ehloHostname: z.string().nullable(),
  bannerMatches: z.boolean(),
  ehloMatches: z.boolean(),
});
export type MailHealthSmtpBannerProbe = z.infer<typeof mailHealthSmtpBannerProbeSchema>;

export const mailHealthDeliverabilityComponentSchema = componentStatusSchema.extend({
  status: optionalProbeStatusSchema,
  /** Hostname the probes were run against (mail.<apex> or operator override). */
  hostname: z.string().nullable(),
  /** IPv4 addresses of the mail endpoints (see `MailHealthResponse.endpoints`). */
  expectedMailIps: z.array(z.string()),
  forwardDns: mailHealthForwardDnsProbeSchema.nullable(),
  /** AAAA coverage on a dual-stack cluster. Optional — older backends omit it. */
  ipv6Dns: mailHealthIpv6DnsProbeSchema.nullable().optional(),
  reverseDns: z.array(mailHealthReverseDnsProbeSchema),
  blocklists: z.array(mailHealthBlocklistProbeSchema),
  certSanMatch: mailHealthCertSanProbeSchema.nullable(),
  smtpBanner: mailHealthSmtpBannerProbeSchema.nullable(),
  /** Rollup: ok / warning / fail / advisory counts across all sub-probes. */
  summary: z.object({
    ok: z.number().int().nonnegative(),
    warning: z.number().int().nonnegative(),
    fail: z.number().int().nonnegative(),
    advisory: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
  }),
});
export type MailHealthDeliverabilityComponent = z.infer<typeof mailHealthDeliverabilityComponentSchema>;

export const mailHealthResponseSchema = z.object({
  healthy: z.boolean(),
  components: z.object({
    pod: mailHealthPodComponentSchema,
    jmap: mailHealthJmapComponentSchema,
    rocksdb: mailHealthRocksdbComponentSchema,
    cert: mailHealthCertComponentSchema,
    tcp: mailHealthTcpComponentSchema,
    /**
     * External deliverability probes (DNS, blocklists, banner, cert SAN
     * match). Optional in the response because rollout is staged: older
     * backends still emit the 5-component shape. Frontend renders the
     * modal section only when this is present.
     */
    deliverability: mailHealthDeliverabilityComponentSchema.optional(),
    /**
     * Per-endpoint port exposure (publisher present + Ready on every node that
     * must answer on the mail ports). Optional — older backends omit it.
     */
    exposure: mailHealthExposureComponentSchema.optional(),
    /** How fresh the standby copies a failover restores are. Optional — older backends omit it. */
    standby: mailHealthStandbyComponentSchema.optional(),
    /** Disk headroom for the mail store's rewrites. Optional — older backends omit it. */
    storage: mailHealthStorageComponentSchema.optional(),
    /** Outbound port 25 from every mail placement node. Optional — older backends omit it. */
    outbound: mailHealthOutboundComponentSchema.optional(),
  }),
  /**
   * The mail endpoint set every per-node / per-address check ran against.
   * Optional — older backends omit it.
   */
  endpoints: mailEndpointSetSchema.optional(),
  checkedAt: z.string().datetime(),
  cachedFor: z.number().int().nonnegative(),
});
export type MailHealthResponse = z.infer<typeof mailHealthResponseSchema>;
export type MailHealthPodComponent = z.infer<typeof mailHealthPodComponentSchema>;
export type MailHealthJmapComponent = z.infer<typeof mailHealthJmapComponentSchema>;
export type MailHealthRocksdbComponent = z.infer<typeof mailHealthRocksdbComponentSchema>;
export type MailHealthCertComponent = z.infer<typeof mailHealthCertComponentSchema>;
export type MailHealthCertPort = z.infer<typeof mailHealthCertPortSchema>;
export type MailHealthTcpComponent = z.infer<typeof mailHealthTcpComponentSchema>;
export type MailHealthTcpPort = z.infer<typeof mailHealthTcpPortSchema>;

// ─── DMARC aggregate reports (ROADMAP R5) ──────────────────────────────────
//
// Stalwart parses the RFC 7489 XML; the platform ingests the parsed objects and
// aggregates them here. Every rate is reported WITH its denominator: a pass
// rate with no message count is exactly the figure that gets acted on when it
// should not be.

export const dmarcPolicySchema = z.enum(['none', 'quarantine', 'reject']);
export type DmarcPolicyValue = z.infer<typeof dmarcPolicySchema>;

export const dmarcRecommendationSchema = z.object({
  policyDomain: z.string(),
  currentPolicy: dmarcPolicySchema.nullable(),
  /** What to publish next, or null when nothing should change yet. */
  recommendedPolicy: dmarcPolicySchema.nullable(),
  passRate: z.number().min(0).max(1).nullable(),
  /** One actionable sentence. Never empty. */
  reason: z.string().min(1),
  /**
   * True only when every threshold is met. The UI gates on this rather than on
   * `recommendedPolicy != null`, so a null-because-unknown can never be read
   * as a null-because-fine.
   */
  ready: z.boolean(),
});
export type DmarcRecommendationResponse = z.infer<typeof dmarcRecommendationSchema>;

export const dmarcDomainSummarySchema = z.object({
  policyDomain: z.string(),
  tenantId: z.string().nullable(),
  reportCount: z.number().int().nonnegative(),
  totalMessages: z.number().int().nonnegative(),
  passMessages: z.number().int().nonnegative(),
  failMessages: z.number().int().nonnegative(),
  dkimPassMessages: z.number().int().nonnegative(),
  spfPassMessages: z.number().int().nonnegative(),
  quarantinedMessages: z.number().int().nonnegative(),
  rejectedMessages: z.number().int().nonnegative(),
  /** Null when there is no denominator — NOT 0, and NOT 1. */
  passRate: z.number().min(0).max(1).nullable(),
  currentPolicy: dmarcPolicySchema.nullable(),
  firstReportAt: z.string().nullable(),
  lastReportAt: z.string().nullable(),
  windowDays: z.number().int().nonnegative(),
  failingSources: z.number().int().nonnegative(),
  recommendation: dmarcRecommendationSchema,
  /**
   * The `p=` of the `_dmarc` record the platform manages for this domain, or
   * null when it manages none. `currentPolicy` is what reporters SAW, which
   * lags a change by up to a day; this is what was published.
   */
  managedPolicy: dmarcPolicySchema.nullable(),
  /**
   * How many `_dmarc` records the platform holds for the domain. More than one
   * is a DNS error (receivers ignore the policy entirely) and the reason
   * `managedPolicy` is null — distinct from "not managed here" (0).
   */
  managedRecordCount: z.number().int().nonnegative(),
  /**
   * Proven relay copies (RELAY sources: recipients' filters and forwarders
   * re-delivering mail the platform signed) that the recommendation leaves
   * out. The pass rate and failing-source count above are the reports' raw
   * figures and still include them.
   */
  relayCopies: z.object({
    messages: z.number().int().nonnegative(),
    sources: z.number().int().nonnegative(),
  }),
});
export type DmarcDomainSummary = z.infer<typeof dmarcDomainSummarySchema>;

/**
 * Change the published policy of a managed `_dmarc` record. Loosening (the way
 * back when legitimate mail is being quarantined) is always accepted. A
 * tightening the recommendation does not back right now — a jump past the
 * next step, or a step while sources still fail — needs
 * `acknowledgeNotRecommended: true`: the domain owner may decide, but only
 * after being told what the reports say.
 */
export const applyDmarcPolicySchema = z.object({
  domain: z.string().min(1).max(253),
  policy: dmarcPolicySchema,
  acknowledgeNotRecommended: z.boolean().optional(),
}).strict();
export type ApplyDmarcPolicyInput = z.infer<typeof applyDmarcPolicySchema>;

export const applyDmarcPolicyResponseSchema = z.object({
  domain: z.string(),
  policy: dmarcPolicySchema,
  recordName: z.string(),
  recordValue: z.string(),
  /**
   * False when the platform is not authoritative for the zone: the record was
   * updated here but must be published at the domain's own DNS provider.
   */
  published: z.boolean(),
});
export type ApplyDmarcPolicyResponse = z.infer<typeof applyDmarcPolicyResponseSchema>;

export const dmarcSourceSummarySchema = z.object({
  sourceIp: z.string(),
  policyDomain: z.string().nullable(),
  messageCount: z.number().int().nonnegative(),
  passCount: z.number().int().nonnegative(),
  failCount: z.number().int().nonnegative(),
  lastSeenAt: z.string().nullable(),
  /** PTR name of the address, looked up through public DNS. */
  reverseDns: z.string().nullable(),
  /** `unknown` when the lookup failed or ran out of time — not "has none". */
  reverseDnsStatus: z.enum(['found', 'none', 'unknown']),
  /** One of this cluster's node addresses. Null when the node list could not be read. */
  isCluster: z.boolean().nullable(),
  /**
   * The domain's CURRENT SPF record allows this address (check_host() pass).
   * Null when it could not be evaluated: a DNS failure, a permerror, or a
   * macro / `ptr` term this check does not expand.
   */
  inSpf: z.boolean().nullable(),
  /**
   * Messages from this address that carried the domain's DKIM signature from
   * the platform's own selectors, whatever the verdict. Null when the stored
   * reports could not be read in time.
   */
  relayedCount: z.number().int().nonnegative().nullable(),
  /**
   * Not one of ours, yet passing on mail we signed: a forwarder, or a
   * recipient's filter that re-delivers what it scanned. Takes evidence, not
   * just a signature header (which anyone can paste on): our signature
   * verified from this address, or the same report holds our own copy of the
   * same messages. Its SPF failing is expected; its DKIM fails when it changed
   * the message. False whenever that cannot be established.
   */
  isRelay: z.boolean(),
});
export type DmarcSourceSummary = z.infer<typeof dmarcSourceSummarySchema>;

export const dmarcOverviewSchema = z.object({
  windowDays: z.number().int().positive(),
  domains: z.array(dmarcDomainSummarySchema).default([]),
  /**
   * Where reports are expected to arrive. Surfaced so an operator can see the
   * address the published `rua=` points at without reading DNS — the previous
   * record pointed at a mailbox that never existed, and nothing showed it.
   */
  intakeLocalPart: z.string(),
});
export type DmarcOverview = z.infer<typeof dmarcOverviewSchema>;

export const dmarcSourcesQuerySchema = z.object({
  domain: z.string().min(1).max(255),
  windowDays: z.coerce.number().int().min(1).max(365).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
export type DmarcSourcesQuery = z.infer<typeof dmarcSourcesQuerySchema>;

// ── Abuse reports (ARF, RFC 5965) ──────────────────────────────────────────
//
// One entry per complaint Stalwart parsed and the platform consumed. Unlike
// the DMARC surface there is no rate and no recommendation: the unit is an
// incident to act on, not a trend.

export const abuseFeedbackTypeSchema = z.enum(['abuse', 'fraud', 'virus', 'other']);
export type AbuseFeedbackType = z.infer<typeof abuseFeedbackTypeSchema>;

export const abuseReportSchema = z.object({
  id: z.string(),
  feedbackType: abuseFeedbackTypeSchema,
  /** The reported domain. Null when the report named none we could read. */
  domain: z.string().nullable(),
  /**
   * Null when the reported domain is not an email domain on this platform —
   * which is itself informative (often a spoof of one of ours), so these are
   * shown rather than filtered out.
   */
  tenantId: z.string().nullable(),
  tenantName: z.string().nullable(),
  originalMailFrom: z.string().nullable(),
  originalRcptTo: z.string().nullable(),
  sourceIp: z.string().nullable(),
  reportingMta: z.string().nullable(),
  /** Who complained — the report's own From. */
  reporter: z.string().nullable(),
  subject: z.string().nullable(),
  /** ARF `Incidents`: one report can stand for many occurrences. */
  incidents: z.number().int().positive(),
  receivedAt: z.string(),
});
export type AbuseReport = z.infer<typeof abuseReportSchema>;

export const abuseReportsOverviewSchema = z.object({
  windowDays: z.number().int().positive(),
  reports: z.array(abuseReportSchema).default([]),
  /** Total in the window, which may exceed `reports.length` once capped. */
  total: z.number().int().nonnegative(),
  /**
   * Where complaints are expected to arrive. Shown for the same reason as the
   * DMARC intake address: an operator should not have to read DNS to find out
   * whether the address a complaint would be sent to actually exists.
   */
  intakeLocalPart: z.string(),
});
export type AbuseReportsOverview = z.infer<typeof abuseReportsOverviewSchema>;

export const abuseReportsQuerySchema = z.object({
  windowDays: z.coerce.number().int().min(1).max(365).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  feedbackType: abuseFeedbackTypeSchema.optional(),
});
export type AbuseReportsQuery = z.infer<typeof abuseReportsQuerySchema>;

// ── TLS-RPT reports (RFC 8460) ─────────────────────────────────────────────
//
// About INBOUND delivery to this platform's MX: a receiver reports whether it
// could negotiate TLS to us. A failure is ours to fix, not the sender's.

export const tlsFailureSchema = z.object({
  resultType: z.string(),
  failedSessionCount: z.number().int().nonnegative(),
  receivingMxHostname: z.string().nullable(),
  sendingMtaIp: z.string().nullable(),
  failureReasonCode: z.string().nullable(),
  additionalInformation: z.string().nullable(),
});
export type TlsFailure = z.infer<typeof tlsFailureSchema>;

export const tlsReportSchema = z.object({
  id: z.string(),
  policyDomain: z.string().nullable(),
  tenantId: z.string().nullable(),
  tenantName: z.string().nullable(),
  /** The receiving operator that sent the report. */
  orgName: z.string().nullable(),
  contactInfo: z.string().nullable(),
  reportId: z.string().nullable(),
  dateRangeStart: z.string().nullable(),
  dateRangeEnd: z.string().nullable(),
  successfulSessions: z.number().int().nonnegative(),
  failedSessions: z.number().int().nonnegative(),
  failures: z.array(tlsFailureSchema).default([]),
  receivedAt: z.string(),
});
export type TlsReport = z.infer<typeof tlsReportSchema>;

export const tlsReportsOverviewSchema = z.object({
  windowDays: z.number().int().positive(),
  reports: z.array(tlsReportSchema).default([]),
  total: z.number().int().nonnegative(),
  /** Sessions across the whole window, so a failure count has a denominator. */
  totalSuccessfulSessions: z.number().int().nonnegative(),
  totalFailedSessions: z.number().int().nonnegative(),
  /**
   * Null when there were no sessions at all — NOT 1. "100% success of nothing"
   * is the same lie the DMARC pass rate is careful not to tell.
   */
  successRate: z.number().min(0).max(1).nullable(),
  intakeLocalPart: z.string(),
});
export type TlsReportsOverview = z.infer<typeof tlsReportsOverviewSchema>;

export const tlsReportsQuerySchema = z.object({
  windowDays: z.coerce.number().int().min(1).max(365).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  /** Only reports that recorded at least one failed session. */
  failingOnly: z.coerce.boolean().optional(),
});
export type TlsReportsQuery = z.infer<typeof tlsReportsQuerySchema>;
