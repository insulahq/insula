import { z } from 'zod';

// ─── On-demand CNPG Backup CR creation (Phase 1 — 2026-05-24) ────────────────
//
// Operator-triggered "Backup Now" — creates a single Backup CR
// (apiVersion: postgresql.cnpg.io/v1) against the named cluster. The CNPG
// operator's barman-cloud plugin sidecar handles the actual pg_basebackup
// and uploads to the configured ObjectStore.
//
// Returns immediately after the CR is accepted by Kubernetes; the actual
// upload runs in the cluster control plane. The operator polls completion
// via the existing /admin/cnpg-backup-catalogue (catalogue refresh) or
// /admin/cnpg-backup-health (rolled-up state) endpoints.

// Lowercase-only DNS label, capped at 50 chars to match the service-layer
// guard (cnpg-backup-now/service.ts:NAME_RE). Mirrors postgres-barman-restore.
// The 50 (not 63) cap matches the upstream guard exactly so a name accepted
// by the schema is always accepted by the service — drop the `i` flag and
// tighten the length to keep the contract honest.
const dnsLabel = z
  .string()
  .min(1)
  .max(50)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, 'must be a DNS-label (lower-case, ≤50 chars)');

export const cnpgBackupNowRequestSchema = z.object({
  namespace: dnsLabel,
  clusterName: dnsLabel,
  /**
   * Optional operator-supplied description, attached to the Backup CR
   * as the `insula.host/description` ANNOTATION (not
   * label — annotations have no charset/length restrictions, so the
   * operator can type spaces and natural-language descriptions like
   * "before tenant import: acme"). Surfaced in the catalogue list.
   * Capped at 200 chars for sensible UI rendering.
   */
  description: z
    .string()
    .max(200)
    .optional(),
});
export type CnpgBackupNowRequest = z.infer<typeof cnpgBackupNowRequestSchema>;

export const cnpgBackupNowResponseSchema = z.object({
  backupName: z.string(),
  namespace: z.string(),
  clusterName: z.string(),
  /** When the CR was created. Useful for the UI to surface ETA. */
  createdAt: z.string(),
});
export type CnpgBackupNowResponse = z.infer<typeof cnpgBackupNowResponseSchema>;

// ─── One on-demand backup's progress ──────────────────────────────────────────
//
// GET /admin/cnpg-backup-now/:namespace/:backupName — what the progress modal
// shows, from the Backup CR. "Backup now" opens that modal, and the
// `postgres.backup` task re-opens it from the task center.

/** CNPG's Backup phases; `unknown` for one this platform does not know. */
export const cnpgBackupRunPhaseSchema = z.enum([
  'pending',
  'started',
  'running',
  'finalizing',
  'completed',
  'failed',
  'unknown',
]);
export type CnpgBackupRunPhase = z.infer<typeof cnpgBackupRunPhaseSchema>;

export const cnpgBackupRunStatusSchema = z.object({
  backupName: z.string(),
  namespace: z.string(),
  clusterName: z.string(),
  description: z.string().nullable(),
  phase: cnpgBackupRunPhaseSchema,
  /** No more changes coming: completed, failed, or the Backup is gone. */
  terminal: z.boolean(),
  /** The Backup CR no longer exists (deleted, or never created). */
  gone: z.boolean(),
  createdAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  stoppedAt: z.string().nullable(),
  /** The instance pod the backup was taken on. */
  instance: z.string().nullable(),
  /** barman's backup id in the object store. */
  backupId: z.string().nullable(),
  beginWal: z.string().nullable(),
  endWal: z.string().nullable(),
  /** CNPG's error on the Backup (for a plugin backup, barman's exit status). */
  error: z.string().nullable(),
  /** barman-cloud's own error line from the instance's sidecar log, when it failed. */
  reason: z.string().nullable(),
});
export type CnpgBackupRunStatus = z.infer<typeof cnpgBackupRunStatusSchema>;
