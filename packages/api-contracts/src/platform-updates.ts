import { z } from 'zod';
import { upgradeInterruptionPreviewSchema } from './platform-upgrade.js';

/** A valid IANA time zone for this runtime. */
function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * ADR-064 §7: when automatic updates may act. Weekdays (0 = Sunday), a start and
 * an end time ("HH:MM", end before start spans midnight, equal = all day), in an
 * IANA time zone.
 */
export const maintenanceWindowSchema = z.object({
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'start must be HH:MM'),
  end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'end must be HH:MM'),
  timeZone: z.string().min(1).max(64).refine(isTimeZone, 'not a known time zone'),
});
export type MaintenanceWindow = z.infer<typeof maintenanceWindowSchema>;

/** What automatic updates did last, and why (shown under the toggle). */
export const autoUpdateStatusSchema = z.object({
  state: z.enum(['off', 'current', 'held', 'waiting-window', 'blocked', 'running', 'started']),
  detail: z.string(),
  target: z.string().nullable(),
  checkedAt: z.string(),
});
export type AutoUpdateStatus = z.infer<typeof autoUpdateStatusSchema>;

export const platformVersionResponseSchema = z.object({
  // Version spine (ADR-045): the three coordinates a consumer should read.
  //   installed — durable record of the release the cluster is on (DB row)
  //   running   — the live pod's version (platform-version ConfigMap → env)
  //   available — newest upstream release seen (null until the poller finds one)
  installed: z.string(),
  running: z.string(),
  available: z.string().nullable(),
  // A UI shows `available` as the newest release: `latestVersion` is the lazy,
  // unverified check and often null on production.
  // Back-compat aliases retained for existing consumers: currentVersion === running,
  // latestVersion === available.
  currentVersion: z.string(),
  latestVersion: z.string().nullable(),
  // Where latestVersion came from. 'none' means the upstream repo has no
  // GitHub releases AND no git tags yet — common on fresh installs. The UI
  // uses this to show a sensible message ("no releases published") instead
  // of an em-dash, and to pick the right CTA for auto-update environments.
  latestSource: z.enum(['releases', 'tags', 'none', 'unreachable']),
  updateAvailable: z.boolean(),
  environment: z.string(),
  autoUpdate: z.boolean(),
  imageUpdateStrategy: z.enum(['auto', 'manual']),
  pendingVersion: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  // W11 verified version-poller (ADR-045): `available` prefers the cosign-VERIFIED
  // value; these expose its provenance so the UI can distinguish a verified
  // available version from the unverified `latestVersion` fallback.
  //   availableVerifiedAt   — ISO timestamp of the last successful verify (null = none yet)
  //   availableVerifyStatus — last poll outcome: 'verified' | 'unsigned' |
  //                           'verify-failed' | 'invalid-manifest' | 'no-releases' (null = never polled)
  //   includePrereleases    — whether the poller considers prerelease tags
  availableVerifiedAt: z.string().nullable(),
  availableVerifyStatus: z.string().nullable(),
  includePrereleases: z.boolean(),
  /** ADR-064 §7: when automatic updates may act (null = none set: they never act). */
  maintenanceWindow: maintenanceWindowSchema.nullable().optional(),
  /** What automatic updates did last, and why. */
  autoUpdateStatus: autoUpdateStatusSchema.nullable().optional(),
});

export const updateSettingsSchema = z.object({
  autoUpdate: z.boolean(),
  // Optional: when present, persists the poller's prerelease-inclusion flag.
  includePrereleases: z.boolean().optional(),
  /** Optional: when present, replaces the maintenance window (null clears it). */
  maintenanceWindow: maintenanceWindowSchema.nullable().optional(),
});

export const triggerUpdateResponseSchema = z.object({
  message: z.string(),
  targetVersion: z.string(),
});

// ── Upgrade pre-flight + apply (ADR-045 W14) ─────────────────────────────────
export const upgradeGateSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(['pass', 'warn', 'fail']),
  detail: z.string(),
  /**
   * A `warn` that only means "a scheduled process has not run yet" — e.g. nodes
   * that apply the release's host changes on their own update timer. Rendered
   * neutrally (catching up), never as a fault. Absent = an ordinary gate.
   */
  scheduled: z.boolean().optional(),
});

export const upgradePreflightResponseSchema = z.object({
  gates: z.array(upgradeGateSchema),
  ok: z.boolean(),
  failures: z.number(),
  warnings: z.number(),
  environment: z.string(),
});

/** A Kubernetes node name (DNS-1123 subdomain). */
const NODE_NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

export const upgradeApplyRequestSchema = z.object({
  /** Explicit target version (CalVer); omitted → the verified available version.
   *  Charset-pinned here (defence-in-depth + no log-injection) on top of the
   *  downstream isValidVersion / gitTagForVersion / patch-time re-validation. */
  version: z
    .string()
    .max(64)
    .regex(/^\d+\.\d+\.\d+(-[A-Za-z0-9.-]{1,40})?$/, 'version must be CalVer X.Y.Z[-suffix]')
    .optional(),
  /** false (default) = dry-run plan only; true = start the upgrade run. */
  apply: z.boolean().optional(),
  /**
   * ADR-064 §5: nodes the operator chooses to upgrade WITHOUT (offline at the
   * start). They catch up through their own update timer when they return.
   * Node names are DNS-1123 subdomains.
   */
  excludeNodes: z
    .array(z.string().max(253).regex(NODE_NAME_RE, 'not a node name'))
    .max(100)
    .optional(),
  /** ADR-064 §8: also take Kubernetes to the release's k3s pin, as a fourth step. */
  upgradeKubernetes: z.boolean().optional(),
});

/** GET …/upgrade/preflight?exclude=a,b — the same exclusions the apply would carry. */
export const upgradePreflightQuerySchema = z.object({
  exclude: z
    .string()
    .max(4096)
    .optional()
    .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter((s) => s !== '') : []))
    .pipe(z.array(z.string().max(253).regex(NODE_NAME_RE, 'not a node name')).max(100)),
});

// ── What a release brings (ADR-064 §6) ───────────────────────────────────────
/**
 * Carried in the cosign-signed release manifest (release.yml) and stored by the
 * version poller once verified. Bounded and charset-pinned on top of the
 * signature: it is rendered in the upgrade review.
 */
/**
 * What a host change interrupts while it runs on a node, from its `# interrupts:`
 * header: `ingress` = it restarts the node's Traefik, so sites are unreachable
 * through that node for a few seconds; `none` = nothing a visitor notices.
 * Absent from manifests cut before the header existed: unknown.
 */
export const hostMigrationInterruptsSchema = z.enum(['ingress', 'none']);
export type HostMigrationInterrupts = z.infer<typeof hostMigrationInterruptsSchema>;

// The key follows the CLI's own naming rule (host-config/host-migrations.ts NAME_RE).
export const releaseHostMigrationSchema = z.object({
  key: z.string().max(120).regex(/^\d+\.\d+\.\d+\/[0-9]{3,}-[a-z0-9][a-z0-9-]*\.sh$/),
  phase: z.enum(['before-services', 'after-services']),
  // Rendered as text today; no control characters for any future renderer.
  description: z.string().min(10).max(200).regex(/^[^\x00-\x1f\x7f]+$/),
  interrupts: hostMigrationInterruptsSchema.optional(),
});
export const releaseSqlMigrationSchema = z.string().max(120).regex(/^\d{4}_[a-z0-9_]+\.sql$/);
export const releasePlatformMigrationSchema = z.string().max(120).regex(/^\d{4}_[a-z0-9_]+$/);
/** A k3s release version: v1.36.5+k3s1. */
export const K3S_VERSION_RE = /^v\d+\.\d+\.\d+\+k3s\d+$/;
/** A released platform version, as its tag names it without the v: 2026.10.9 or 2026.10.9-rc.2. */
export const RELEASE_VERSION_RE = /^\d{4}\.\d{1,2}\.\d+(-rc\.\d+)?$/;
/**
 * One workload an upgrade restarts, starts or removes — scripts/release-workload-changes.py
 * renders the release's production overlay and each earlier tag's, and lists what differs.
 */
export const releaseWorkloadChangeSchema = z.object({
  kind: z.enum(['Deployment', 'StatefulSet', 'DaemonSet', 'Cluster']),
  namespace: z.string().max(63).regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/),
  name: z.string().max(253).regex(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/),
  change: z.enum(['restart', 'added', 'removed']),
});
export type ReleaseWorkloadChange = z.infer<typeof releaseWorkloadChangeSchema>;
export const releaseContentsSchema = z.object({
  hostMigrations: z.array(releaseHostMigrationSchema).max(1000),
  migrations: z.object({
    sql: z.array(releaseSqlMigrationSchema).max(5000),
    platform: z.array(releasePlatformMigrationSchema).max(1000),
  }),
  /** ADR-064 §8: the k3s version the release's bootstrap pins (absent before 2026.10.7). */
  k3sVersion: z.string().max(40).regex(K3S_VERSION_RE).nullable().optional(),
  /**
   * Per earlier version, the workloads an upgrade from it restarts, starts or removes
   * (absent in 2026.10.9 and older). The review looks up the installed version.
   */
  workloadChanges: z.record(z.string().max(40).regex(RELEASE_VERSION_RE), z.array(releaseWorkloadChangeSchema).max(500)).optional(),
});
export type ReleaseContents = z.infer<typeof releaseContentsSchema>;

/** A workload the upgrade restarts beside the platform's own services, as the review lists it. */
export const upgradeWorkloadItemSchema = releaseWorkloadChangeSchema.extend({
  /** What it is, for an operator: "Mail server", "Webmail (Bulwark)", "Platform database". */
  label: z.string(),
  /** What the restart does to it, from its live replicas and rollout strategy where they can be read. */
  impact: z.string(),
});
export type UpgradeWorkloadItem = z.infer<typeof upgradeWorkloadItemSchema>;

/** GET /admin/platform/upgrade/changes — what an upgrade to the available release changes. */
export const upgradeChangesResponseSchema = z.object({
  fromVersion: z.string().nullable(),
  toVersion: z.string().nullable(),
  /** false = the release's manifest carries no contents (cut before they existed). */
  known: z.boolean(),
  databaseMigrations: z.number().int(),
  platformMigrations: z.number().int(),
  hostChanges: z.array(z.object({
    key: z.string(),
    phase: z.enum(['before-services', 'after-services']),
    description: z.string(),
    /** Absent when the release's manifest predates the `# interrupts:` header. */
    interrupts: hostMigrationInterruptsSchema.optional(),
    /** The nodes this change still has to run on. */
    nodes: z.array(z.string()),
  })),
  /** Nodes that have not reported their host-migration state: unknown, not "nothing to do". */
  unreportedNodes: z.array(z.string()),
  /**
   * ADR-064 §8: the opt-in Kubernetes step. `current` = the lowest kubelet in the
   * cluster; `target` = the release's k3s pin; `offer` only for a safe hop (newer,
   * same or next minor); `reason` says why not otherwise.
   */
  kubernetes: z.object({
    current: z.string().nullable(),
    target: z.string().nullable(),
    offer: z.boolean(),
    reason: z.string().nullable(),
  }).optional(),
  /**
   * What else the upgrade restarts, starts or removes besides the management API and the
   * panels (the interruption preview reads those live): the mail server, webmail, the
   * platform database, the reconcilers. `known` = false when the release does not list
   * them for the installed version (a release cut before the list existed, a version
   * older than the list goes back, or a development build) — unknown, not "nothing".
   */
  workloads: z.object({
    known: z.boolean(),
    items: z.array(upgradeWorkloadItemSchema),
  }).optional(),
});
export type UpgradeChangesResponse = z.infer<typeof upgradeChangesResponseSchema>;

// ── Upgrade runs (ADR-064) ─────────────────────────────────────────────────────
export const upgradeRunStepSchema = z.enum(['prepare-nodes', 'update-services', 'finish', 'upgrade-kubernetes', 'done']);
export type UpgradeRunStep = z.infer<typeof upgradeRunStepSchema>;

/**
 * One node in a run. `excluded` is a node upgraded without — it updates on its
 * own timer when back; `waiting` is a node the run waits for (not Ready). Only
 * `failed` is a fault.
 */
export const upgradeRunNodeStateSchema = z.enum([
  'queued', 'updating', 'ready', 'waiting', 'excluded', 'failed',
]);
export const upgradeRunNodeSchema = z.object({
  node: z.string(),
  state: upgradeRunNodeStateSchema,
  /** The node's CLI version as last reported (null = not reported). */
  cliVersion: z.string().nullable(),
  /** One line an operator can act on. */
  detail: z.string(),
  /**
   * The release's host changes this step applies on the node: before-services
   * ones while preparing, all of them when finishing. null = not reported yet.
   */
  hostChanges: z.object({ done: z.number().int(), total: z.number().int() }).nullable().optional(),
});
export type UpgradeRunNode = z.infer<typeof upgradeRunNodeSchema>;

export const upgradeRunSchema = z.object({
  id: z.string(),
  fromVersion: z.string().nullable(),
  toVersion: z.string(),
  mode: z.enum(['manual', 'auto']),
  /** cancelled = stopped by an operator before the services changed; rolled-back = a rollback took over. */
  status: z.enum(['running', 'succeeded', 'failed', 'cancelled', 'rolled-back']),
  step: upgradeRunStepSchema,
  excludedNodes: z.array(z.string()),
  /** ADR-064 §8: the k3s version the run's Kubernetes step targets (null = no such step). */
  kubernetesVersion: z.string().nullable().optional(),
  nodes: z.array(upgradeRunNodeSchema),
  message: z.string().nullable(),
  startedAt: z.string(),
  stepStartedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type UpgradeRun = z.infer<typeof upgradeRunSchema>;

export const upgradeApplyResponseSchema = z.object({
  action: z.string(),
  target: z.string().nullable(),
  reason: z.string(),
  proceed: z.boolean(),
  applied: z.boolean(),
  gitRepository: z.string().nullable(),
  environment: z.string(),
  summary: z.string(),
  /** ADR-064: the run an apply started (null on a dry-run or a refusal). */
  runId: z.string().nullable().optional(),
  /** Dry run: what would restart while the release lands. Null on an apply, or when the cluster could not be read. */
  interruption: upgradeInterruptionPreviewSchema.nullable(),
});

export const rollbackRequestSchema = z.object({
  /** false (default) = dry-run preview; true = perform the rollback re-pin. */
  apply: z.boolean().optional(),
  /** false (default) = revision only; true = ALSO revert Longhorn snapshots (destructive). */
  restoreData: z.boolean().optional(),
});
export type RollbackRequest = z.infer<typeof rollbackRequestSchema>;

// ── Upgrade post-flight (ADR-045 W14 follow-up) ──────────────────────────────
// After an apply re-pins Flux, the cluster reconciles asynchronously. Post-flight
// observes convergence (running==target, CNPG healthy, Deployments available, no
// crashloops). A still-reconciling result right after the re-pin is EXPECTED; it
// only becomes actionable once it persists for `abortThreshold` consecutive
// observations (the scheduler's controlled cadence), at which point the verdict
// flips to `abort-recommended` so the operator can roll back.
export const upgradePostflightResponseSchema = z.object({
  /** idle = no upgrade in flight; reconciling = applied, not yet converged; healthy = converged + clean. */
  phase: z.enum(['idle', 'reconciling', 'healthy']),
  /** Escalation verdict over the consecutive-failure streak. */
  verdict: z.enum(['idle', 'healthy', 'reconciling', 'abort-recommended']),
  /** How many consecutive non-healthy observations have accrued (reset to 0 on healthy/idle). */
  consecutiveFailures: z.number(),
  /** consecutiveFailures at/above this → verdict `abort-recommended`. */
  abortThreshold: z.number(),
  /** The in-flight target version (platform_settings pending_update_version), or null when idle. */
  pendingVersion: z.string().nullable(),
  /** The live pod's running version. */
  runningVersion: z.string(),
  gates: z.array(upgradeGateSchema),
  ok: z.boolean(),
  failures: z.number(),
  warnings: z.number(),
  /** ISO timestamp of the last observer run that advanced the streak, or null if never run. */
  lastCheckedAt: z.string().nullable(),
  environment: z.string(),
});
export type UpgradePostflightResponse = z.infer<typeof upgradePostflightResponseSchema>;

// ── Host-migration preview (ADR-045 W14 follow-up) ───────────────────────────
// Host-migration SCRIPTS are embedded in the platform-ops binary (they travel
// with each release), so the backend cannot enumerate the actual pending scripts.
// What it CAN surface is whether host-migrations would RUN during an upgrade —
// the `host-migrations-desired` ConfigMap mode (observe = report-only, enforce =
// applied by the daily host-config timer / on the next platform-ops run).
export const hostMigrationsPreviewResponseSchema = z.object({
  /** observe = report-only; enforce = applied; absent = no policy CM; unknown = unreadable. */
  mode: z.enum(['observe', 'enforce', 'absent', 'unknown']),
  /** True only when mode === enforce (host-migrations actually run). */
  willRun: z.boolean(),
  /** Operator-facing one-liner. */
  note: z.string(),
});
export type HostMigrationsPreviewResponse = z.infer<typeof hostMigrationsPreviewResponseSchema>;

// ── Release notes for a target version ───────────────────────────────────────
// The operator is asked to approve an upgrade; "what changed" is part of that
// decision and used to live only in the GitHub release page. The backend
// already talks to the Releases API to discover versions, so it proxies the
// release body too — the browser needs no internet, and a cluster with no
// egress degrades to an honest "couldn't fetch" instead of a dead link.

/** CalVer/SemVer MAJOR.MINOR.PATCH, no leading-zero segments, optional
 *  `-<suffix>`. Mirrors the backend's VERSION_RE. Anchored on purpose: the
 *  value is interpolated into an outbound URL, so anything looser would be an
 *  SSRF surface. */
export const PLATFORM_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.]+)?$/;

export const platformChangelogQuerySchema = z.object({
  version: z.string().regex(PLATFORM_VERSION_PATTERN, 'version must be MAJOR.MINOR.PATCH with an optional -suffix'),
});
export type PlatformChangelogQuery = z.infer<typeof platformChangelogQuerySchema>;

export const platformChangelogResponseSchema = z.object({
  /** The version the notes belong to, without a leading `v`. */
  version: z.string(),
  /** Release body as published (markdown), or null when there is nothing to show. */
  notes: z.string().nullable(),
  /** `release` = real notes; `none` = no release/body for this tag (a dev build,
   *  or a release published without notes); `unreachable` = GitHub could not be
   *  reached. The UI must distinguish "nothing to say" from "we don't know". */
  source: z.enum(['release', 'none', 'unreachable']),
  /** Link to the release page, when one exists. */
  url: z.string().nullable(),
});
export type PlatformChangelogResponse = z.infer<typeof platformChangelogResponseSchema>;

export type PlatformVersionResponse = z.infer<typeof platformVersionResponseSchema>;
export type UpdateSettings = z.infer<typeof updateSettingsSchema>;
export type TriggerUpdateResponse = z.infer<typeof triggerUpdateResponseSchema>;
export type UpgradeGate = z.infer<typeof upgradeGateSchema>;
export type UpgradePreflightResponse = z.infer<typeof upgradePreflightResponseSchema>;
export type UpgradeApplyRequest = z.infer<typeof upgradeApplyRequestSchema>;
export type UpgradeApplyResponse = z.infer<typeof upgradeApplyResponseSchema>;

/**
 * Per-node host-migration status (ADR-045 W10c + ADR-056), relayed to the API by
 * the host-config-reconciler DaemonSet from the status document platform-ops
 * writes after each converge.
 *
 * Exists because a failed migration blocks every later one and was previously
 * invisible until someone SSHed in: the DEV cluster sat at 11 pending behind a
 * single failure for five weeks before anyone noticed.
 */
export const hostMigrationItemSchema = z.object({
  key: z.string(),
  state: z.enum([
    'applied',
    'already-applied',
    'would-run',
    'run-failed',
    'blocked',
    'skipped',
    // ADR-064: an after-services script waiting for the services to run its release.
    'deferred',
    'invalid',
  ]),
  error: z.string().nullable().optional(),
  /** ADR-064 §3: before-services | after-services (absent from older CLIs). */
  phase: z.enum(['before-services', 'after-services']).nullable().optional(),
  /** ADR-056: how many consecutive times this has failed, and since when. */
  attempt: z.number().int().nullable().optional(),
  failingSince: z.string().nullable().optional(),
  /** Operator-recorded reason from a `.skipped` marker. */
  skipReason: z.string().nullable().optional(),
  /**
   * ADR-056 §5: `true` on an `already-applied` item recorded by a `.baseline`
   * marker — a fresh bootstrap of that release already produced its end state,
   * so it NEVER RAN on this node. Absent/null for a script that really ran.
   */
  baseline: z.boolean().nullable().optional(),
});
export type HostMigrationItem = z.infer<typeof hostMigrationItemSchema>;

export const hostMigrationNodeStatusSchema = z.object({
  node: z.string(),
  /** null when the node has never converged — normal on a fresh install. */
  collectedAt: z.string().nullable(),
  mode: z.string().nullable(),
  source: z.string().nullable(),
  ok: z.boolean().nullable(),
  appliedCount: z.number().int(),
  failedCount: z.number().int(),
  blockedCount: z.number().int(),
  pendingCount: z.number().int(),
  skippedCount: z.number().int(),
  /** A script whose name/version failed validation — it will NEVER run. */
  invalidCount: z.number().int(),
  /** ADR-064: after-services scripts waiting for the services to run their release. */
  deferredCount: z.number().int().optional(),
  /**
   * A whole-run refusal, e.g. the catalog exceeded MAX_SCRIPTS. This arrives
   * with `ok: false` and an EMPTY item list — the run never got far enough to
   * produce per-item state — so it must be surfaced on its own, or the node
   * renders as healthy while applying nothing at all.
   */
  reason: z.string().nullable().optional(),
  items: z.array(hostMigrationItemSchema),
  /** Why this node has no data, when it has none. */
  note: z.string().nullable().optional(),
  /**
   * The node has NEVER converged — no host-migration state has ever been
   * relayed from it. This is a fault, not a "not yet".
   *
   * A converge runs hourly from `platform-ops-host-config.timer`, so a node
   * that has been up for more than an hour and still reports nothing does not
   * have that timer. Silence looked identical to health here: the production
   * cluster was bootstrapped 2026-08-13 with the timer never installed (the
   * bootstrap "already at <version>" path skipped it), and sat for two weeks
   * with an EMPTY migration ledger while every page showed green — including
   * the traefik wait-for-plugin-registry fix for its own 2026-08-20 outage.
   */
  neverConverged: z.boolean().optional(),
  /**
   * The reconciler itself is not publishing for this node — the node exists in
   * the cluster but has no host-config-drift ConfigMap at all. Distinct from
   * `neverConverged`: there, the relay works and has nothing to relay.
   */
  reconcilerMissing: z.boolean().optional(),
  /** Shell commands that fix this node, in order. Rendered verbatim in the UI. */
  remediation: z.array(z.string()).optional(),
  /**
   * The node's insula CLI version, as its last converge reported it. A release's
   * host-migrations ship inside that binary, so a node on an older CLI has not
   * seen them yet. null = not reported (a CLI that predates the field).
   */
  cliVersion: z.string().nullable().optional(),
  /**
   * The node's CLI is older than the cluster's release — its host changes for
   * that release are still to come (the node updates on its own timer). null
   * when either version is unknown.
   */
  cliBehind: z.boolean().nullable().optional(),
  /**
   * ADR-064 §6: the node can verify a release (its pinned cosign key is present
   * and parses). false blocks an upgrade; null = a CLI that predates the field.
   */
  trustAnchor: z.boolean().nullable().optional(),
  /**
   * Whether k3s's config pins the node's Kubernetes name. Unpinned, a hostname
   * change at the next k3s start registers the machine as a NEW node beside its
   * own (seen on production). `mismatch`: the config names another node, so
   * the next start renames it. null = not reported (a CLI that predates the
   * field, or not a k3s node).
   */
  nodeNamePin: z.object({
    state: z.enum(['pinned', 'unpinned', 'mismatch']),
    registeredAs: z.string(),
    pinnedAs: z.string().nullable(),
  }).nullable().optional(),
});
export type HostMigrationNodeStatus = z.infer<typeof hostMigrationNodeStatusSchema>;

/**
 * A node checks for its update hourly from CLI 2026.10.7 (host migration
 * 2026.10.7/0002); before that, daily with up to an hour of jitter. A node on an
 * older CLI — or one too old to report its version — can take up to a day to
 * catch up after the services moved on (the first upgrade from 2026.10.6).
 */
const HOURLY_UPDATE_CHECK_SINCE = [2026, 10, 7] as const;

export function nodeChecksForUpdatesHourly(cliVersion: string | null | undefined): boolean {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(cliVersion ?? '');
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < HOURLY_UPDATE_CHECK_SINCE.length; i++) {
    if (v[i] !== HOURLY_UPDATE_CHECK_SINCE[i]) return (v[i] ?? 0) > HOURLY_UPDATE_CHECK_SINCE[i];
  }
  return true;
}

export const hostMigrationStatusResponseSchema = z.object({
  nodes: z.array(hostMigrationNodeStatusSchema),
  /** True when ANY node has a failed, blocked or invalid migration, or refused
   *  the whole run. Drives the alert. */
  degraded: z.boolean(),
  /** Runbook the UI links to for remediation. */
  runbookUrl: z.string(),
  /** The release the nodes are compared against (the cluster's running version). */
  targetVersion: z.string().nullable().optional(),
});
export type HostMigrationStatusResponse = z.infer<typeof hostMigrationStatusResponseSchema>;

// ─── R29a: request validation for a route that previously cast ─────────
//
// These fields are consumed by the service as `if (input.X !== undefined)`,
// so before this schema a MISSPELLED field was not a 400 — it was a field the
// service skipped, and the route answered 200 having changed nothing.
// `.strict()` is the point: Zod's default STRIPS unknown keys, which would
// preserve exactly that silence.

export const capacityCheckRequestSchema = z.object({
  // Kubernetes quantity strings ('500m', '2Gi'), parsed downstream — validated
  // here as present and non-empty rather than re-implementing the grammar.
  cpu: z.string().min(1).max(32),
  memory: z.string().min(1).max(32),
  storage: z.string().min(1).max(32),
}).strict();
export type CapacityCheckRequest = z.infer<typeof capacityCheckRequestSchema>;
