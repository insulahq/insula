import { z } from 'zod';

/**
 * RFC 1123 hostname (label) syntax, anchored.
 *
 * The migration Job's shell script and the placement DB row both
 * consume node names as text. Without this constraint, a `super_admin`
 * (or any code path that bypasses the API) could inject shell
 * metacharacters via `targetNode` or via the `*_node` fields in
 * placement updates. The values flow into `sh -c` inside the rsync
 * Job (`backend/src/modules/mail-admin/migration.ts`), which mounts
 * the live RocksDB DataStore PVC.
 *
 * Kubernetes already constrains Node `metadata.name` to this syntax,
 * so anything legitimately coming from the cluster will pass. The
 * regex is intentionally tighter than Kubernetes' RFC 1123 subdomain:
 * we accept up to 253 chars, alphanumeric labels separated by `.`
 * or `-`, no uppercase, no underscores, no shell metacharacters.
 */
export const kubernetesNodeNameSchema = z.string()
  .min(1)
  .max(253)
  .regex(
    /^[a-z0-9]([a-z0-9-.]{0,251}[a-z0-9])?$/,
    'must be a valid RFC 1123 Kubernetes node name (lowercase alphanumeric, dot, dash)',
  );

export const mailMigrationStartRequestSchema = z.object({
  targetNode: kubernetesNodeNameSchema,
  newGiB: z.number().int().min(1).max(2048).optional(),
  confirm: z.literal(true),
});

export const mailMigrationStateSchema = z.enum(['queued', 'preflight', 'snapshotting', 'scaling-down', 'swapping-pvc', 'scaling-up', 'verifying', 'done', 'failed', 'rolled-back']);
export type MailMigrationState = z.infer<typeof mailMigrationStateSchema>;

export const mailMigrationStatusResponseSchema = z.object({
  runId: z.string(),
  sourceNode: z.string(),
  targetNode: z.string(),
  // Phase 1 streamline (2026-05-15): replaced rsync/cutover with
  // swapping-pvc + scaling-up. PVC name is stable across migrations;
  // data moves via the restic snapshot the CronJob produces every
  // 2 minutes (see runMigrationStateMachine in migration.ts).
  state: mailMigrationStateSchema,
  currentStep: z.string().nullable(),
  progressBytes: z.number().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  // When each step began (migration 0143) and how long it took; the closing
  // 'done' / 'failed' entry has seconds=null. Empty for runs before 0143.
  stepTimings: z.array(z.object({
    step: z.string(),
    at: z.string(),
    seconds: z.number().nullable(),
  })).optional(),
});

export type MailMigrationStartRequest = z.infer<typeof mailMigrationStartRequestSchema>;
export type MailMigrationStatusResponse = z.infer<typeof mailMigrationStatusResponseSchema>;

export const nodeCandidateSchema = z.object({
  hostname: z.string(),
  freeMemoryBytes: z.number(),
  freeDiskBytes: z.number(),
  role: z.string(),
  ready: z.boolean(),
});

/**
 * Mail port exposure modes — 3 operator-intent surfaces (2026-05-28).
 *
 *   activeNodeOnly    — Stalwart pod binds mail hostPorts directly on
 *                       the active node. No haproxy. Minimal attack
 *                       surface. Single-VPS / debugging.
 *
 *   assignedMailNodes — haproxy DS runs on every node in the operator-
 *                       chosen {primary, secondary, tertiary} set.
 *                       Mode-switch refused unless the active node is
 *                       in that set (so DNS + data plane stay consistent
 *                       with operator placement intent).
 *
 *   allServerNodes    — haproxy DS runs on every server-role node, PLUS
 *                       the active node if it's not server-role (e.g.
 *                       active=worker). Maximum redundancy: mail
 *                       survives a server-tier outage as long as the
 *                       active node is up.
 *
 * Pre-2026-05-28 the enum was ['thisNodeOnly', 'allServerNodes'];
 * 'thisNodeOnly' was renamed for clarity (migration 0034). The old
 * value is no longer accepted at the API boundary; the migration
 * rewrites any stored 'thisNodeOnly' to 'activeNodeOnly' on first
 * platform-api start after this fix lands.
 */
export const mailPortExposureModeEnum = z.enum([
  'activeNodeOnly',
  'assignedMailNodes',
  'allServerNodes',
]);
export type MailPortExposureMode = z.infer<typeof mailPortExposureModeEnum>;

export const mailPlacementResponseSchema = z.object({
  primaryNode: z.string().nullable(),
  secondaryNode: z.string().nullable(),
  tertiaryNode: z.string().nullable(),
  activeNode: z.string().nullable(),
  drState: z.enum(['healthy', 'degraded', 'failing-over', 'failed-over', 'failing-back']),
  autoFailoverEnabled: z.boolean(),
  failoverThresholdSeconds: z.number(),
  lastFailoverAt: z.string().nullable(),
  portExposureMode: mailPortExposureModeEnum,
  candidateNodes: z.array(nodeCandidateSchema),
  // Node-count gates surfaced to the UI so the placement controls can be
  // disabled BEFORE the operator submits an invalid change (the same gate
  // is enforced server-side in updateMailPlacement — UI here is advisory).
  //
  //   readyNodeCount       — number of Ready candidate nodes (server OR
  //                          worker role). Secondary placement requires >=2,
  //                          tertiary requires >=3. Equals
  //                          candidateNodes.filter(ready).length.
  //   readyServerNodeCount — number of Ready candidate nodes with the
  //                          server role ONLY (workers excluded). The mail
  //                          HA-proxy port-exposure modes (assignedMailNodes
  //                          + allServerNodes) require >=2.
  readyNodeCount: z.number().int().nonnegative(),
  readyServerNodeCount: z.number().int().nonnegative(),
  // Drift state: when operator changes mail_primary_node but doesn't
  // run a migration, primary ≠ active. The frontend surfaces a yellow
  // banner inviting the operator to migrate now; without this surface
  // the cluster silently drifts until the next reboot/migration.
  // Both populated → drift; either null → no drift to report.
  drift: z.object({
    primaryNode: z.string(),
    activeNode: z.string(),
  }).nullable(),
  // Migration-failure recovery banner: when a "Move now" migration
  // fails halfway, we preserve the operator's declared intent
  // (mail_primary_node = new) but surface the failure so they can
  // retry without losing the trigger. Populated from the most recent
  // FAILED mail.migration task whose target_node == current primary
  // (i.e., the migration that tried to satisfy the current intent).
  lastFailedMigration: z.object({
    targetNode: z.string(),
    errorMessage: z.string(),
    failedAt: z.string(),
  }).nullable(),
});

export const mailPlacementUpdateRequestSchema = z.object({
  // Node names persist to system_settings and flow into the
  // migration Job's shell script. Use the strict node-name schema
  // (rejects shell metacharacters) instead of a plain string.
  //
  // 2026-05-28: primaryNode is REQUIRED + non-null. The system must
  // always have a designated primary — that's the node Stalwart's
  // Deployment pins to via topology-spread + the source-of-truth for
  // mail data. Bootstrap auto-populates it from the live Stalwart pod
  // (see ensureMailStackPlacementApplied's primary self-heal). When
  // the operator changes primary, the frontend opens a 3-choice modal
  // (move-now / move-later / cancel) — see UX flow doc.
  //
  // secondaryNode / tertiaryNode remain nullable: those are
  // "Warm Standby Mail Server" assignments that drive both the
  // mail-stack-standby-replicate DaemonSet (data pre-staging) and
  // auto-failover candidate list (dr-watcher). null on either =
  // "no standby + no auto-failover via this slot".
  primaryNode: kubernetesNodeNameSchema,
  secondaryNode: kubernetesNodeNameSchema.nullable().optional(),
  tertiaryNode: kubernetesNodeNameSchema.nullable().optional(),
  autoFailoverEnabled: z.boolean().optional(),
  failoverThresholdSeconds: z.number().int().min(60).max(3600).optional(),
}).refine(
  (d) => {
    const nodes = [d.primaryNode, d.secondaryNode, d.tertiaryNode].filter(Boolean);
    return new Set(nodes).size === nodes.length;
  },
  { message: 'Primary, secondary and tertiary nodes must be distinct' },
);

/**
 * Response shape for `PATCH /admin/mail/placement`. `standbyTasks` lists the
 * nodes the save made standbys, each with the Task Center task that follows
 * its first copy — the UI opens its progress modal. Empty when the standby set
 * did not change; absent from an older backend.
 */
export const mailPlacementUpdateResponseSchema = z.object({
  updated: z.literal(true),
  standbyTasks: z.array(z.object({ node: z.string(), taskId: z.string().uuid() })).optional(),
});

export const mailFailoverRequestSchema = z.object({
  // Same hostname constraint as mailMigrationStartRequestSchema —
  // failover flows through the same migration Job code path.
  targetNode: kubernetesNodeNameSchema.nullable(),
  confirm: z.literal(true),
});

export const mailFailbackRequestSchema = z.object({
  confirm: z.literal(true),
});

export const mailPortExposureUpdateSchema = z.object({
  mode: mailPortExposureModeEnum,
});

/**
 * Response shape for `PATCH /admin/mail/port-exposure`.
 *
 * 2026-05-16: returns `taskId` so the operator UI can open the progress
 * modal immediately. When the caller is a service-account (no user.sub
 * in the JWT), the backend runs the op synchronously and returns
 * `taskId: null` — the work is already done by the time the response
 * is observed.
 */
export const mailPortExposureUpdateResponseSchema = z.object({
  updated: z.literal(true),
  taskId: z.string().uuid().nullable(),
});

export const mailPortExposureResponseSchema = z.object({
  mode: mailPortExposureModeEnum,
  proxyProtocolActive: z.boolean(),
  daemonSetStatus: z.object({
    ready: z.number(),
    desired: z.number(),
  }).nullable(),
  // Number of Ready, server-role nodes in the cluster. The non-
  // activeNodeOnly modes (assignedMailNodes + allServerNodes) require
  // >=2 server-role nodes — the UI disables those radio options below
  // the threshold; the same gate is enforced server-side in
  // validateModeSwitchAgainstDb. Workers do NOT count toward this gate.
  readyServerNodeCount: z.number().int().nonnegative(),
});

export type MailPlacementResponse = z.infer<typeof mailPlacementResponseSchema>;
export type MailPlacementUpdateRequest = z.infer<typeof mailPlacementUpdateRequestSchema>;
export type MailPlacementUpdateResponse = z.infer<typeof mailPlacementUpdateResponseSchema>;
export type MailFailoverRequest = z.infer<typeof mailFailoverRequestSchema>;
export type MailFailbackRequest = z.infer<typeof mailFailbackRequestSchema>;
export type MailPortExposureUpdate = z.infer<typeof mailPortExposureUpdateSchema>;
export type MailPortExposureUpdateResponse = z.infer<typeof mailPortExposureUpdateResponseSchema>;
export type MailPortExposureResponse = z.infer<typeof mailPortExposureResponseSchema>;
export type NodeCandidate = z.infer<typeof nodeCandidateSchema>;

export const mailRunStartedResponseSchema = z.object({
  runId: z.string(),
});
export type MailRunStartedResponse = z.infer<typeof mailRunStartedResponseSchema>;

export const mailRunCancelResponseSchema = z.object({
  runId: z.string(),
  alreadyCancelled: z.boolean(),
  terminalState: z.string().nullable(),
});
export type MailRunCancelResponse = z.infer<typeof mailRunCancelResponseSchema>;

export const mailFailoverReadinessResponseSchema = z.object({
  systemTier: z.enum(['local', 'ha']),
  autoFailoverEnabled: z.boolean(),
  candidateCount: z.number(),
  shouldWarn: z.boolean(),
  reasons: z.array(z.string()),
});
export type MailFailoverReadinessResponse = z.infer<typeof mailFailoverReadinessResponseSchema>;
