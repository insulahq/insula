import { z } from 'zod';
import { mailboxRestoreModeSchema, restoreJobStatusSchema } from './restore.js';

// ─── One-button tenant DR recover (gap G1) ───────────────────────────────────
//
// `POST /api/v1/admin/dr/tenants/:tenantId/recover` orchestrates the existing
// restore-cart endpoints (provision → create cart → add items → execute) in a
// single admin call, recovering a tenant's data from an off-site bundle.
//
// The route reuses the real cart handlers via Fastify `app.inject`; these
// schemas describe only the outer recover request/response.

/**
 * Restorable component kinds a DR recover can pull from a bundle.
 *
 * Subset of the DB `backup_component_name` enum: `secrets` are re-issued by
 * provisioning (never restored from a bundle), so they are excluded here.
 */
export const drRecoverComponentSchema = z.enum(['files', 'mailboxes', 'config']);
export type DrRecoverComponent = z.infer<typeof drRecoverComponentSchema>;

/**
 * Request body for `POST /admin/dr/tenants/:tenantId/recover`.
 *
 * Every field is optional — an empty body recovers every component present in
 * the tenant's newest COMPLETED bundle, re-provisioning the namespace first.
 */
export const drRecoverRequestSchema = z.object({
  /** Bundle (`backup_jobs.id`) to recover from. Omit → newest COMPLETED bundle for the tenant. */
  bundleId: z.string().min(1).optional(),
  /** Components to recover. Omit → all present (completed) in the bundle. */
  components: z.array(drRecoverComponentSchema).min(1).optional(),
  /**
   * Optional node placement (gap G2). Forwarded into the provision step
   * (`triggerProvisionSchema.targetNode`) so the recovered tenant's resources
   * land on this specific cluster node — the provision endpoint validates the
   * node exists and pins the tenant to it. Omit → the provisioner auto-picks.
   * See `backend/src/modules/dr-recover/routes.ts`.
   */
  targetNode: z.string().min(1).optional(),
  /**
   * Cross-cluster MIGRATION source (R20): a backup target config id that this
   * cluster has for ANOTHER cluster's tenant backup target (mounted read-only).
   * When set, the bundle is opened + the re-created tenant's backup_jobs row is
   * registered against THIS target instead of the local tenant-class store — so
   * cluster B imports cluster A's tenant straight from A's target with no prep
   * on A. Omit → the local tenant-class store (normal same-cluster recover).
   */
  targetConfigId: z.string().min(1).optional(),
  /** Mailbox merge strategy for the mailboxes item. Default `merge-skip-duplicates`. */
  mailboxMode: mailboxRestoreModeSchema.optional(),
  /** Re-provision namespace/PVC/file-manager before restoring. Default `true`. */
  provision: z.boolean().optional(),
  /**
   * Run the post-restore reconcile (rebuild ingress + regenerate mail DKIM +
   * redeploy workloads). Omit → AUTO: runs only when this call re-created a
   * deleted tenant (fresh, empty namespace — always safe). Set `true` to FORCE
   * it for an EXISTING tenant that lost its namespace to a dead node (node-loss
   * recovery) — this redeploys the tenant's workloads, so only use it when the
   * namespace is gone, NOT to restore data into a healthy running tenant. Set
   * `false` to skip it even on a re-create.
   */
  reconcile: z.boolean().optional(),
  /**
   * Run the recover in the background and report through the task center
   * (`dr.recover` task, `dr-recover` modal). The call answers as soon as the
   * request is validated and the task exists — `{ taskId, tenantId }` (see
   * `drRecoverStartedSchema`) instead of the terminal result, which lands in
   * the task's details. Omit → the synchronous call scripts and the batch
   * recover use, answering with the terminal `DrRecoverResponse`.
   */
  background: z.boolean().optional(),
});
export type DrRecoverRequest = z.infer<typeof drRecoverRequestSchema>;

/**
 * Post-restore auto-reconcile report. After the restore cart completes the
 * recover route best-effort re-establishes the platform-side state the bundle
 * itself cannot carry: k8s Ingress (rebuilt from restored `ingress_routes`),
 * mail send-readiness (DKIM regenerated in Stalwart per email domain), and the
 * tenant's workloads (redeployed from their restored spec). Each step is
 * best-effort — a failure is counted here and surfaced in `residualGaps`, and
 * NEVER fails the recover. Absent when no reconcile ran (recover failed before
 * restore, or the cluster clients were unavailable).
 */
export const drRecoverReconcileSchema = z.object({
  /** k8s Ingress rebuild from the restored `ingress_routes` rows. */
  ingress: z.enum(['reconciled', 'failed', 'skipped']),
  /** Mail send-readiness: DKIM regenerated in Stalwart per tenant email domain. */
  mail: z.object({
    domainsTotal: z.number().int().nonnegative(),
    dkimRegenerated: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  /** Tenant workloads redeployed from their restored `deployments` rows. */
  workloads: z.object({
    total: z.number().int().nonnegative(),
    redeployed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
});
export type DrRecoverReconcile = z.infer<typeof drRecoverReconcileSchema>;

/**
 * Response body (wrapped in the standard `{ data }` envelope).
 *
 * The recover route drives the EXISTING synchronous `/execute` endpoint, so by
 * the time it returns, `status` is already terminal (`done` | `failed`). The
 * client can still `GET /admin/restores/carts/:cartId` for per-item detail.
 */
export const drRecoverResponseSchema = z.object({
  /** Restore cart (`restore_jobs.id`) created and executed. */
  cartId: z.string(),
  /** Bundle the recover ran against. */
  bundleId: z.string(),
  /** Components actually queued, in apply order (config → files → mailboxes). */
  components: z.array(drRecoverComponentSchema),
  /** Whether re-provisioning ran as part of this call. */
  provisioned: z.boolean(),
  /** Terminal cart status from the synchronous `/execute` call — `failed` too when the databases cart (`databasesCartId`) failed. */
  status: restoreJobStatusSchema,
  /**
   * True when the tenant's DB row was ABSENT and this call re-created it from
   * the bundle's `meta.tenant` block (preserving the original tenantId +
   * namespace) before running provision + restore — the S4 cross-cluster /
   * cheap-multi-region unlock. False on the normal recover-an-existing-tenant
   * path. See `backend/src/modules/dr-recover/recreate.ts`.
   */
  recreated: z.boolean(),
  /**
   * Human-readable residual manual steps the operator must still perform after
   * a re-create+restore (empty on the normal path). Data + config are restored,
   * but e.g. workloads are not auto-redeployed and mail principals may need a
   * sync — the recover route cannot close these gaps on its own.
   */
  residualGaps: z.array(z.string()),
  /**
   * Best-effort post-restore reconcile report (ingress / mail DKIM / workloads).
   * Present when the reconcile ran after a completed restore; absent otherwise.
   */
  reconcile: drRecoverReconcileSchema.optional(),
  /**
   * The cart that restored the databases after the reconcile redeployed their
   * instances (`status` is `failed` when it failed). Absent when they were
   * restored with the data, in `cartId`.
   */
  databasesCartId: z.string().optional(),
});
export type DrRecoverResponse = z.infer<typeof drRecoverResponseSchema>;

// ─── Batch recover-all (S3: cluster rebuilt → restore N tenants at once) ──────

export const drRecoverAllRequestSchema = z.object({
  /**
   * Explicit tenants to recover (each with its newest completed bundle). Omit
   * to auto-select — see `scope`.
   */
  tenantIds: z.array(z.string().min(1)).optional(),
  /**
   * Auto-selection scope when `tenantIds` is omitted:
   *  - 'missing' (default): only tenants that have a completed bundle AND whose
   *    kubernetes namespace is ABSENT — the post-cluster-rebuild set. NEVER
   *    touches a live tenant.
   *  - 'all': every tenant with a completed bundle (disruptive — restores over
   *    live tenants too; explicit opt-in).
   */
  scope: z.enum(['missing', 'all']).default('missing'),
  /** Preview the target set + resolved bundles WITHOUT executing any recover. */
  dryRun: z.boolean().default(false),
  /** Forwarded to each per-tenant recover (node placement for re-created tenants). */
  targetNode: z.string().min(1).optional(),
  /** Forwarded to each per-tenant recover; omit → all components in each bundle. */
  components: z.array(drRecoverComponentSchema).min(1).optional(),
  /**
   * Run even when the encryption-key preflight reports a mismatch (R25 §4).
   *
   * The refusal exists because a mismatch normally means the recover cannot
   * succeed — but it is a judgement about stored credentials, and an operator
   * who intends to re-enter every one of them by hand is entitled to proceed.
   * Ignored on a dry run, which never refuses.
   */
  allowEncryptionKeyMismatch: z.boolean().default(false),
  /**
   * Run the batch in the background and report through the task center
   * (`dr.recover-all` task, `dr-recover-all` modal; each tenant is a child
   * `dr.recover` task). The call answers once the target set is resolved and
   * the encryption-key gate has passed — `{ taskId, total }` (see
   * `drRecoverAllStartedSchema`). Ignored on a dry run.
   */
  background: z.boolean().optional(),
});
export type DrRecoverAllRequest = z.infer<typeof drRecoverAllRequestSchema>;
/**
 * What a CALLER sends: every field with a `.default()` is optional here, unlike
 * the parsed `DrRecoverAllRequest` where the default has already been applied.
 * The UI builds requests against this one so adding a defaulted field does not
 * become a compile error at every call site.
 */
export type DrRecoverAllRequestInput = z.input<typeof drRecoverAllRequestSchema>;

/** One tenant selected for recovery (also the dry-run preview row). */
export const drRecoverAllTargetSchema = z.object({
  tenantId: z.string(),
  tenantName: z.string().nullable(),
  bundleId: z.string(),
  /** Whether the tenant's namespace currently exists (false = lost → re-create). */
  namespacePresent: z.boolean(),
  // ── ROADMAP R25 §3: bundle provenance, so a fleet migration can be judged
  //    BEFORE it starts rather than per-tenant as it fails. ────────────────
  /** When the chosen bundle finished. Null only if the row predates the column. */
  bundleCreatedAt: z.string().nullable(),
  /** Age of that bundle in whole days — the number an operator actually reasons about. */
  bundleAgeDays: z.number().int().nonnegative().nullable(),
  /** Components the bundle actually contains (`config`, `files`, `mailboxes`, `secrets`). */
  components: z.array(z.string()),
});
export type DrRecoverAllTarget = z.infer<typeof drRecoverAllTargetSchema>;

/**
 * A tenant that will NOT be recovered, and why (ROADMAP R25 §3).
 *
 * The resolver used to drop these with a bare `continue`, so a batch recover
 * reported "12 targets" and said nothing about the three tenants it had passed
 * over. For a fleet migration that is the wrong silence: "which tenants have a
 * usable bundle" is the question being asked, and an omission reads identically
 * to a tenant that does not exist.
 */
export const drRecoverAllSkippedSchema = z.object({
  tenantId: z.string(),
  tenantName: z.string().nullable(),
  /**
   * `deleted`: deleted on purpose (a `deleted` lifecycle transition exists). Its
   * bundles are retained so it CAN be recovered — one by one, from Recover
   * Tenant — never swept back in by a fleet "recover all".
   */
  reason: z.enum(['no_completed_bundle', 'namespace_present', 'deleted']),
  /** Status of the newest bundle of ANY status — `partial`/`failed`/null. */
  latestBundleStatus: z.string().nullable(),
  latestBundleAt: z.string().nullable(),
});
export type DrRecoverAllSkipped = z.infer<typeof drRecoverAllSkippedSchema>;

/** Per-tenant outcome of a batch recover. */
export const drRecoverAllResultSchema = drRecoverAllTargetSchema.extend({
  ok: z.boolean(),
  /** Terminal recover status ('done' | 'failed' | null on a transport error). */
  status: restoreJobStatusSchema.nullable(),
  recreated: z.boolean(),
  error: z.string().nullable(),
});
export type DrRecoverAllResult = z.infer<typeof drRecoverAllResultSchema>;

// ── ROADMAP R25 §4: encryption-key preflight ─────────────────────────────────

/** Where one probed ciphertext came from. Never carries the secret itself. */
export const drEncryptionProbeSourceSchema = z.enum([
  'backup_target',
  'image_pull_credential',
  /** A tenant's restic repository on a migration source (`ref` = tenant id). */
  'bundle_repository',
]);
export type DrEncryptionProbeSource = z.infer<typeof drEncryptionProbeSourceSchema>;

/**
 * Outcome of one decrypt attempt.
 *
 * `malformed` and `absent` are NOT failures: a column that holds no envelope
 * says nothing about the key, and treating it as a failure would let one legacy
 * plaintext row block a migration. Only `ok` and `wrong_key` are evidence.
 */
export const drEncryptionProbeVerdictSchema = z.enum(['ok', 'wrong_key', 'malformed', 'absent']);
export type DrEncryptionProbeVerdict = z.infer<typeof drEncryptionProbeVerdictSchema>;

export const drEncryptionProbeSchema = z.object({
  source: drEncryptionProbeSourceSchema,
  /** Identifier of the row probed (config id / deployment id) — never a secret. */
  ref: z.string(),
  /** Operator-recognisable label for that row (target name, deployment name). */
  label: z.string().nullable(),
  verdict: drEncryptionProbeVerdictSchema,
});
export type DrEncryptionProbe = z.infer<typeof drEncryptionProbeSchema>;

/**
 * Can this cluster read its own encrypted credentials?
 *
 * `unverified` is deliberately distinct from `ok`: with nothing to probe there
 * is no evidence either way, and an empty probe set reported as a pass is the
 * familiar bug where absence satisfies every assertion.
 */
export const drEncryptionKeyPreflightSchema = z.object({
  verdict: z.enum(['ok', 'mismatch', 'unverified']),
  /** Probes that could actually test the key (`ok` + `wrong_key`). */
  probed: z.number().int().nonnegative(),
  ok: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  probes: z.array(drEncryptionProbeSchema),
  /** Operator-facing explanation, including what the check does NOT cover. */
  summary: z.string(),
  /** What to do about a mismatch. Null when there is nothing to fix. */
  remedy: z.string().nullable(),
});
export type DrEncryptionKeyPreflight = z.infer<typeof drEncryptionKeyPreflightSchema>;

export const drRecoverAllResponseSchema = z.object({
  dryRun: z.boolean(),
  scope: z.enum(['missing', 'all']),
  total: z.number().int().nonnegative(),
  /** Recovered = ok && status==='done'. */
  recovered: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  /** Present on a dry run: the tenants that WOULD be recovered. */
  targets: z.array(drRecoverAllTargetSchema).optional(),
  /** Present on a real run: the per-tenant outcomes. */
  results: z.array(drRecoverAllResultSchema).optional(),
  /**
   * Tenants deliberately NOT included, with a reason (R25 §3). Always present —
   * an empty array is the claim "nothing was passed over", which is only
   * trustworthy if the field is populated on every response.
   */
  skipped: z.array(drRecoverAllSkippedSchema).default([]),
  /**
   * R25 §4. Always present, on preview and run alike — an absent field would be
   * indistinguishable from a clean check, which is exactly the reassurance this
   * is meant to withhold.
   */
  encryptionKey: drEncryptionKeyPreflightSchema,
});
export type DrRecoverAllResponse = z.infer<typeof drRecoverAllResponseSchema>;

/** One restorable bundle of a tenant, as the Recover Tenant screen lists it. */
export const drRecoveryBundleSchema = z.object({
  id: z.string(),
  /** When the capture started — "taken at". */
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  status: z.string(),
  /** `scheduled`, `admin`, `tenant`, … — who or what took it. */
  trigger: z.string(),
  label: z.string().nullable(),
  /** The captured data: the sum of the components' sizes (the bundle row itself is only a manifest). */
  sizeBytes: z.number().nonnegative(),
  components: z.array(z.object({ component: z.string(), sizeBytes: z.number().nonnegative() })),
  expiresAt: z.string().nullable(),
});
export type DrRecoveryBundle = z.infer<typeof drRecoveryBundleSchema>;

/**
 * GET /admin/dr/tenants/:tenantId/recovery-info[?bundleId=] → what is being
 * recovered: the tenant (from its row, or — once deleted — from its bundle's
 * manifest) and every restorable bundle.
 */
export const drRecoveryInfoSchema = z.object({
  tenantId: z.string(),
  name: z.string(),
  deleted: z.boolean(),
  deletedAt: z.string().nullable(),
  /** Where the tenant facts come from: its row, the bundle manifest, or nowhere readable. */
  source: z.enum(['live', 'bundle', 'none']),
  /** The bundle whose manifest supplied the facts (deleted tenants). */
  infoFromBundleId: z.string().nullable(),
  /** Why the facts are missing, when the manifest could not be read. */
  infoError: z.string().nullable(),
  status: z.string().nullable(),
  planName: z.string().nullable(),
  storageTier: z.string().nullable(),
  primaryNode: z.string().nullable(),
  namespace: z.string().nullable(),
  /** Whether that namespace exists in the cluster now; null when it could not be checked. */
  namespacePresent: z.boolean().nullable(),
  /** It exists but Kubernetes is still deleting it (right after a tenant delete). */
  namespaceTerminating: z.boolean(),
  resources: z.object({ cpuLimit: z.number(), memoryLimit: z.number(), storageLimit: z.number() }).nullable(),
  bundles: z.array(drRecoveryBundleSchema),
});
export type DrRecoveryInfo = z.infer<typeof drRecoveryInfoSchema>;
