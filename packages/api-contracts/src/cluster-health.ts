import { z } from 'zod';

export const componentReadinessSchema = z.object({
  name: z.string(),
  namespace: z.string(),
  kind: z.enum(['Deployment', 'DaemonSet']),
  desired: z.number(),
  ready: z.number(),
  healthy: z.boolean(),
  message: z.string().optional(),
});
export type ComponentReadiness = z.infer<typeof componentReadinessSchema>;

export const nodeSubsystemStatusSchema = z.enum(['healthy', 'degraded', 'missing']);
export type NodeSubsystemStatus = z.infer<typeof nodeSubsystemStatusSchema>;

export const nodeSubsystemReportSchema = z.object({
  nodeName: z.string(),
  calico: nodeSubsystemStatusSchema,
  calicoMessage: z.string().optional(),
  longhornCsi: nodeSubsystemStatusSchema,
  longhornCsiMessage: z.string().optional(),
  csiDriverRegistered: z.boolean(),
});
export type NodeSubsystemReport = z.infer<typeof nodeSubsystemReportSchema>;
