import { z } from 'zod';

export const upgradeDeploymentPhaseSchema = z.enum(['pending', 'downloading', 'starting', 'ready', 'error']);
export type UpgradeDeploymentPhase = z.infer<typeof upgradeDeploymentPhaseSchema>;

export const upgradeDeploymentProgressSchema = z.object({
  name: z.string(),
  label: z.string(),
  desiredReplicas: z.number(),
  readyReplicas: z.number(),
  imageTag: z.string().nullable(),
  versionManaged: z.boolean(),
  atTarget: z.boolean(),
  /** Coarse roll phase for this component (optional — older backends omit it). */
  phase: upgradeDeploymentPhaseSchema.optional(),
});
export type UpgradeDeploymentProgress = z.infer<typeof upgradeDeploymentProgressSchema>;

export const upgradeProgressResponseSchema = z.object({
  targetTag: z.string().nullable(),
  total: z.number(),
  atTarget: z.number(),
  ready: z.number(),
  percent: z.number(),
  readable: z.boolean(),
  deployments: z.array(upgradeDeploymentProgressSchema),
});
export type UpgradeProgressResponse = z.infer<typeof upgradeProgressResponseSchema>;

export const upgradeAffectedServiceSchema = z.object({
  name: z.string(),
  label: z.string(),
  impact: z.string(),
});
export type UpgradeAffectedService = z.infer<typeof upgradeAffectedServiceSchema>;

export const upgradeInterruptionPreviewSchema = z.object({
  services: z.array(upgradeAffectedServiceSchema),
  nodeCount: z.number().nullable(),
  singleNode: z.boolean(),
  /** No second replica for at least one user-facing service (from the Deployments, not the node count). */
  noRedundancy: z.boolean().optional(),
  summary: z.string(),
  tenantWorkloadsAffected: z.boolean(),
});
export type UpgradeInterruptionPreview = z.infer<typeof upgradeInterruptionPreviewSchema>;

export const upgradeRollbackResponseSchema = z.object({
  ok: z.boolean(),
  dataRestored: z.boolean(),
  reason: z.string().nullable(),
  summary: z.string(),
  manifest: z.object({
    toVersion: z.string(),
    previousRef: z.record(z.string(), z.string()),
    rescueSnapshots: z.number(),
  }).nullable(),
});
export type UpgradeRollbackResponse = z.infer<typeof upgradeRollbackResponseSchema>;
