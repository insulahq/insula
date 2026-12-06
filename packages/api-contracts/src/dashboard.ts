import { z } from 'zod';
import { mailThrottleSchema } from './mail-limits.js';

// ─── Legacy four-counter endpoint ────────────────────────────────────────────
//
// The original GET /admin/dashboard payload. Retained because clients still
// call it; the richer payloads below are additions, not a replacement.

export const dashboardResponseSchema = z.object({
  total_tenants: z.number(),
  active_tenants: z.number(),
  total_domains: z.number(),
  total_backups: z.number(),
  platform_version: z.string(),
});

export type DashboardResponse = z.infer<typeof dashboardResponseSchema>;

/**
 * Dashboard payloads for both panels.
 *
 * Split in two on purpose. The dashboard needs roughly two dozen distinct
 * facts; asking for them one endpoint at a time costs 23 requests on open and
 * 46 a minute while polling, against a per-user limit of 100 — two browser
 * tabs and an operator is throttling themselves. Worse, eleven of those reads
 * leave the API for the kube API or Stalwart, so the cost scales with the
 * number of people watching rather than with the rate the data changes.
 *
 *   `summary`  everything answerable from the platform database. Cheap, polled
 *              on a short interval.
 *   `live`     everything that has to leave the API — nodes, capacity, live
 *              metrics, mail, WAF. Expensive, polled on a long interval.
 *
 * Every section carries its own `SectionState`, so one slow or failing source
 * degrades a single tile rather than emptying the page. A section that is
 * `failed` still renders — with its last known shape and an explicit reason —
 * because a blank tile and a broken tile look identical to an operator.
 */

export const sectionStateEnum = z.enum(['ok', 'stale', 'failed']);
export type SectionState = z.infer<typeof sectionStateEnum>;

export const dashboardSectionSchema = z.object({
  state: sectionStateEnum,
  /** Present when state !== 'ok'. Operator-facing, never a raw stack. */
  reason: z.string().nullable().default(null),
  /** When the underlying source was last read successfully. */
  observedAt: z.string().nullable().default(null),
});
export type DashboardSection = z.infer<typeof dashboardSectionSchema>;

/** Wraps a payload with the state of the source that produced it. */
function section<T extends z.ZodTypeAny>(data: T) {
  return dashboardSectionSchema.extend({ data: data.nullable() });
}

// ── alerts ──────────────────────────────────────────────────────────
//
// An alert tile may only exist where a notification category exists to raise
// it. `categoryId` is that link, and it is REQUIRED: a tile with no category
// is a tile nothing can ever produce, which is how the first draft of this
// dashboard grew a "low free memory" warning that no code path could fire.

/**
 * An in-page action an alert can trigger INSTEAD of navigating.
 *
 * `categoryId` cannot carry this: the volume-fullness and orphaned-volume
 * alerts share `admin.cluster_storage_capacity`, and `href` is shared too, so
 * neither discriminates. A named token does, and a closed enum makes a typo a
 * compile error rather than a chip that silently navigates.
 *
 * `href` stays populated alongside it as the fallback — a surface that does not
 * implement the action still has somewhere to go.
 */
export const dashboardAlertActionSchema = z.enum(['orphaned-volumes', 'dns-drift']);
export type DashboardAlertAction = z.infer<typeof dashboardAlertActionSchema>;

export const dashboardAlertSchema = z.object({
  /** The notification category this alert corresponds to. */
  categoryId: z.string().min(1),
  severity: z.enum(['warning', 'critical']),
  /** Headline figure — a count, or a percentage like "94%". */
  value: z.string().min(1),
  title: z.string().min(1),
  /** One line naming the subject. */
  subtitle: z.string(),
  /** Panel-relative path this tile opens. */
  href: z.string().min(1),
  /**
   * Open something in place instead of following `href`. `nullish` rather than
   * defaulted so the dozen existing `alert({...})` call sites stay untouched;
   * consumers test truthiness, which covers both absent and null.
   */
  action: dashboardAlertActionSchema.nullish(),
  /** Label/value pairs for the hover card. */
  detail: z.array(z.tuple([z.string(), z.string()])).default([]),
  /** Closing line: what to do, or why it is not as bad as it looks. */
  note: z.string().nullable().default(null),
});
export type DashboardAlert = z.infer<typeof dashboardAlertSchema>;

/**
 * One subject behind a warning figure on a status tile: what it is, and why it
 * counts. A figure that turns amber or red has to say WHICH — "2 overdue"
 * alone sends the operator hunting for the two. A list holds at most
 * DASHBOARD_SUBJECT_LIMIT; the figure beside it is the total.
 */
export const DASHBOARD_SUBJECT_LIMIT = 5;
export const dashboardSubjectSchema = z.object({
  name: z.string(),
  detail: z.string(),
});
export type DashboardSubject = z.infer<typeof dashboardSubjectSchema>;
const subjects = () => z.array(dashboardSubjectSchema).default([]);

// ── shared resource shapes ──────────────────────────────────────────

/**
 * The triad. `inUse` is what is actually consumed; `committed` is what has
 * been reserved and cannot be handed to anything else even while idle;
 * `total` is the ceiling. The gap between the first two is the whole point —
 * production runs at 12% CPU usage and 92% CPU commitment.
 *
 * `inUse` is NULLABLE, and the null carries weight: it means the metrics API
 * did not answer, which is a different claim from "nothing is running". The
 * two used to share one value — zero — and the UI guessed between them by
 * testing `inUse === 0 && committed > 0`. On production that guess was wrong
 * for 23 of 27 tenants: metrics-server was answering, and they were simply
 * using less than a millicore, so every one of them was told its CPU usage
 * was unavailable. Producers MUST send null for "not measured" and a number,
 * zero included, for anything they did measure.
 */
export const resourceTriadSchema = z.object({
  inUse: z.number().nullable(),
  committed: z.number(),
  total: z.number(),
  unit: z.string(),
  /** storage is consumed, not reserved — the UI hides the committed band. */
  kind: z.enum(['reserve', 'consume']).default('reserve'),
  /**
   * Node memory only: the working set less process memory, kept OUT of
   * `inUse` (which is then process memory). Mostly page cache, which the
   * kernel hands back when memory runs short, so it is drawn inside free; it
   * also holds shared memory (database buffers, memory-backed volumes) and
   * kernel memory, which the kubelet does not report apart and the kernel
   * cannot hand back. Before the split, a production node
   * with no tenant on it read 8.0 GiB in use — 4.9 GiB processes, 3.2 GiB
   * cache — and looked like the busiest node in the cluster. Absent or null
   * when not measured (or not applicable: CPU, disk, tenants); `inUse` is then
   * the whole working set, as before.
   */
  cache: z.number().nullable().optional(),
  /**
   * Node disk only: space Longhorn never commits to volumes (the disks'
   * storageReserved), in the triad's unit. Committed is measured against
   * total less this — the figure the storage warning uses. Production showed
   * the same disk at 67% committed here (of the whole disk) and 80% in the
   * warning (of the disk less 51 GiB held back). Absent or null when not
   * measured or not applicable; nothing held back then.
   */
  reserved: z.number().nullable().optional(),
});
export type ResourceTriad = z.infer<typeof resourceTriadSchema>;

// ── admin ───────────────────────────────────────────────────────────

export const adminNodeSchema = z.object({
  name: z.string(),
  role: z.string(),
  ready: z.boolean(),
  cpu: resourceTriadSchema,
  memory: resourceTriadSchema,
  /**
   * The node's disk as Longhorn sees it: in use (everything on the disk),
   * committed (the size of every volume replica placed here), total. null
   * when Longhorn could not be read or does not know the node.
   */
  disk: resourceTriadSchema.nullable().default(null),
  /** Root filesystem fill (bytes or inodes, whichever is fuller), from the kubelet. */
  diskUsedPct: z.number().nullable(),
  pods: z.number(),
  calico: z.enum(['ok', 'warn', 'crit', 'unknown']),
  csi: z.enum(['ok', 'warn', 'crit', 'unknown']),
  evictionsLastHour: z.number(),
  pressures: z.array(z.string()),
  kubeletVersion: z.string().nullable(),
  ingressMode: z.string().nullable(),
  tenantWorkloads: z.boolean(),
});
export type AdminNode = z.infer<typeof adminNodeSchema>;

/**
 * What losing one node would affect.
 *
 * `tenants`: active customer tenants that depend on the node. One on local
 * storage with workloads, volumes or data there stays down until the node is
 * back; one on HA storage counts where it runs or has its volume attached,
 * and restarts on another node.
 * `mail`: the node's part in mail. `active` is where mail runs now;
 * `secondary`/`tertiary` are failover targets; `standby` holds a standby copy
 * without being one (the primary, while mail runs on a failover node).
 * `staysDown`: losing the node leaves mail down until it is back — mail runs
 * there and cannot fail over (automatic failover off, or no usable target).
 */
export const nodeLossSchema = z.object({
  node: z.string(),
  tenants: z.number().int(),
  mail: z.object({
    role: z.enum(['active', 'secondary', 'tertiary', 'standby']),
    staysDown: z.boolean(),
  }).nullable(),
});
export type NodeLoss = z.infer<typeof nodeLossSchema>;

export const adminDashboardSummarySchema = z.object({
  generatedAt: z.string(),
  alerts: section(z.array(dashboardAlertSchema)),
  tenants: section(z.object({
    active: z.number(), total: z.number(),
    routes: z.number(), domains: z.number(),
    provisioningInFlight: z.number(),
    /** The tenants being provisioned, oldest first. */
    provisioning: subjects(),
  })),
  backups: section(z.object({
    /** One entry per shim class: system, tenant, mail. */
    classes: z.array(z.object({
      backupClass: z.enum(['system', 'tenant', 'mail']),
      /**
       * When this class last produced a backup: system — the platform
       * database's newest completed base backup; tenant — the newest finished
       * bundle; mail — the mail store's newest snapshot.
       */
      lastSuccessAt: z.string().nullable(),
      targetName: z.string().nullable(),
      targetKind: z.string().nullable(),
      /** A target, a success, and no scheduled run missed beyond its grace. */
      healthy: z.boolean(),
      /** Why `healthy` is what it is, in the operator's words. */
      healthDetail: z.string().nullable().default(null),
      /**
       * Bytes this class takes up on its targets — its folder, as the class
       * pages show it: system — everything under the system target's prefixes
       * (database base backups + WAL, etcd, DR bundles); tenant — every
       * tenant's repositories and bundle files on every target holding any;
       * mail — the mail store's snapshot repository (separate from the mailbox
       * data inside tenant bundles). Null when it has not been measured.
       */
      repoBytes: z.number().nullable(),
      /** When `repoBytes` was measured (the oldest measurement it sums). */
      repoMeasuredAt: z.string().nullable().default(null),
      /** `repoBytes` is a floor: the measurement was cut short, or a target the class is bound to could not be listed. */
      repoBytesPartial: z.boolean().default(false),
    })),
    bundles: z.number(),
    repoBytes: z.number().nullable(),
    tenantsNeverBackedUp: z.number(),
    /** The tenants with no backup yet. */
    neverBackedUp: subjects(),
  })),
  certificates: section(z.object({
    issued: z.number(), wildcards: z.number(),
    nearestExpiryDays: z.number().nullable(), failing: z.number(),
    /** Certificates whose renewal is overdue by the renewal policy (half the renewal window gone, or expired). */
    overdue: z.number(),
    /** Certificates overdue or failing — the two overlap, so this is not their sum. */
    needsAttention: z.number().default(0),
    /** The overdue and failing certificates, soonest expiry first. */
    attention: subjects(),
  })),
  database: section(z.object({
    archivingHealthy: z.boolean(), walBytes: z.number().nullable(),
    volumeBytes: z.number().nullable(), pressurePct: z.number().nullable(),
    breakerTripped: z.boolean(),
  })),
  updates: section(z.object({
    /** False when a verified release newer than the installed one is available. */
    platformCurrent: z.boolean(),
    platformInstalled: z.string().nullable().default(null),
    /** The newest release that passed signature verification. */
    platformAvailable: z.string().nullable().default(null),
    /** Deployments with a newer catalog version they can upgrade to. */
    deploymentsBehind: z.number(),
    behind: subjects(),
    autoUpgradeEnabled: z.number(),
    /** Deployments running a catalog version past its end-of-life date. */
    eolRuntimes: z.number(),
    eol: subjects(),
  })),
  scheduledTasks: section(z.object({
    total: z.number(), enabled: z.number(),
    failed24h: z.number(),
    /** The jobs whose last run, in the last 24 hours, failed. */
    failed: subjects(),
    /** Enabled jobs that have never run. */
    neverRun: z.number().default(0),
    /**
     * @deprecated Always 0 — nothing ever computed it; replaced by `neverRun`.
     * Kept for one release so an admin panel still on the previous build,
     * which renders it, reads 0 rather than "undefined" during an upgrade.
     */
    overdue: z.number().default(0),
    neverRunJobs: subjects(),
  })),
  recentChanges: section(z.array(z.object({
    severity: z.enum(['ok', 'warning', 'critical']),
    label: z.string(), actor: z.string(), at: z.string(),
  }))),
});
export type AdminDashboardSummary = z.infer<typeof adminDashboardSummarySchema>;

export const adminDashboardLiveSchema = z.object({
  generatedAt: z.string(),
  cluster: section(z.object({
    cpu: resourceTriadSchema,
    memory: resourceTriadSchema,
    storage: resourceTriadSchema,
    /**
     * Where the disk actually went, in GB. Null when Longhorn could not be
     * read — an absent breakdown must not render as a cluster holding zero.
     *
     * `imagesAndOther` is the remainder: container images, logs, and anything
     * on the node that is neither a Longhorn volume nor mail. It is named as
     * a remainder rather than as "images" because that is what it is — on
     * production it is ~25 GB of which ~18 GB is containerd.
     */
    storageBreakdown: z.object({
      tenants: z.number(),
      mail: z.number(),
      system: z.number(),
      imagesAndOther: z.number(),
    }).nullable(),
    nodeCount: z.number(),
    /** Whether the other nodes have room for the requests of the largest one. */
    survivesSingleNodeLoss: z.boolean(),
    /** The largest node by CPU: the one the capacity test removes. */
    worstNode: z.string().nullable(),
    /**
     * The node whose loss would affect the most, judged by what depends on it
     * rather than by its size. Null when that could not be read.
     */
    worstNodeLoss: nodeLossSchema.nullable(),
  })),
  nodes: section(z.array(adminNodeSchema)),
  mail: section(z.object({
    sent7d: z.number(), queueDepth: z.number(), queueReachable: z.boolean(),
    mailboxes: z.number(), emailDomains: z.number(),
    rateLimited7d: z.number(), overQuotaMailboxes: z.number(),
    /** The mailboxes at or over quota, fullest first. */
    overQuota: subjects(),
  })),
  /* Alerts that only the cluster can answer — volume fullness and orphaned
     pods. They arrive on the slow refresh and the UI appends them to the fast
     band, so the attention row fills in two stages rather than waiting. */
  clusterAlerts: section(z.array(dashboardAlertSchema)),
  webDefence: section(z.object({
    blocked24h: z.number(), critical24h: z.number(),
    distinctSources: z.number(),
    /**
     * Addresses on the Banned IPs list right now — the same platform-origin
     * decisions the list shows by default (WAF auto-bans, traffic detection,
     * operator bans, permanent bans), one per address. The community feed is
     * excluded, as it is from the list. null when the CrowdSec LAPI could not
     * be read: an unknown count must not render as zero bans.
     */
    activeBans: z.number().nullable(),
    /**
     * The addresses actually hammering the platform, worst first. An operator
     * asked for these in place of the most-hit rule id: a rule number says
     * what tripped, an address says who — and only the second one can be
     * blocked, allowlisted or handed to an upstream.
     */
    topOffenders: z.array(z.object({ ip: z.string(), hits: z.number() })),
    topRuleId: z.string().nullable(), wafEnabled: z.boolean(),
    recent: z.array(z.object({
      severity: z.enum(['warning', 'critical']),
      label: z.string(), source: z.string(), at: z.string(),
    })),
  })),
});
export type AdminDashboardLive = z.infer<typeof adminDashboardLiveSchema>;

// ── tenant ──────────────────────────────────────────────────────────

export const tenantSiteSchema = z.object({
  host: z.string(),
  application: z.string(),
  /** The application's deployment status, or `inactive` when the route itself is switched off. */
  status: z.string(),
  tlsState: z.enum(['valid', 'pending', 'expired', 'none']),
  tlsDaysRemaining: z.number().nullable(),
  trafficGb7d: z.number(),
  requests7d: z.number().nullable(),
  blocked7d: z.number(),
  diskGb: z.number().nullable(),
  cronJobs: z.number(),
  lastDeployedAt: z.string().nullable(),
});
export type TenantSite = z.infer<typeof tenantSiteSchema>;

export const tenantDashboardSummarySchema = z.object({
  generatedAt: z.string(),
  alerts: section(z.array(dashboardAlertSchema)),
  plan: section(z.object({
    name: z.string(),
    bandwidthUsedGb: z.number(), bandwidthLimitGb: z.number(),
    bandwidthResetDays: z.number().nullable(), bandwidthCapped: z.boolean(),
  })),
  mail: section(z.object({
    mailboxes: z.number(), maxMailboxes: z.number(),
    storageUsedGb: z.number(), storageLimitGb: z.number(),
    /** The largest single mailbox, as a fraction of its own quota. */
    fullestMailboxPct: z.number().nullable(),
    fullestMailboxAddress: z.string().nullable(),
    /**
     * The busiest domain's mail today, against the daily limit. The limit is
     * per mail domain, so `sentToday` is that one domain's count, not a sum.
     */
    sentToday: z.number(), dailyLimit: z.number(), hourlyLimit: z.number(),
    sentTodayDomain: z.string().nullable(),
    outboundSuspended: z.boolean(),
    /** Domains a sending limit is holding back or refusing right now. */
    throttles: z.array(mailThrottleSchema),
  })),
  domains: section(z.object({
    domains: z.number(), verified: z.number(),
    /** Days until the earliest scheduled renewal (a third of the lifetime before expiry), 0 when due. */
    certificates: z.number(),
    /** Whole days until the earliest scheduled renewal; 0 = due now (the renewal point is reached). */
    nearestRenewalDays: z.number().nullable(),
  })),
  backups: section(z.object({
    restorePoints: z.number(),
    newestAt: z.string().nullable(), oldestAt: z.string().nullable(),
    coversFiles: z.boolean(), coversDatabases: z.boolean(),
  })),
  scheduledTasks: section(z.object({
    total: z.number(), enabled: z.number(),
    failed24h: z.number(), nextRunAt: z.string().nullable(),
  })),
  recentChanges: section(z.array(z.object({
    severity: z.enum(['ok', 'warning', 'critical']),
    label: z.string(), actor: z.string(), at: z.string(),
  }))),
});
export type TenantDashboardSummary = z.infer<typeof tenantDashboardSummarySchema>;

export const tenantDashboardLiveSchema = z.object({
  generatedAt: z.string(),
  resources: section(z.object({
    cpu: resourceTriadSchema,
    memory: resourceTriadSchema,
    storage: resourceTriadSchema,
  })),
  sites: section(z.array(tenantSiteSchema)),
  blocked: section(z.array(z.object({
    severity: z.enum(['warning', 'critical']),
    label: z.string(), host: z.string(), at: z.string(),
  }))),
});
export type TenantDashboardLive = z.infer<typeof tenantDashboardLiveSchema>;
