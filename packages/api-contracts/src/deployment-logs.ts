import { z } from 'zod';

/** One line of an application's log, or a Kubernetes event about its pod. */
export const deploymentLogLineSchema = z.object({
  source: z.enum(['K8S', 'APP']),
  text: z.string(),
  timestamp: z.string(),
  level: z.enum(['info', 'warning', 'error']),
});
export type DeploymentLogLine = z.infer<typeof deploymentLogLineSchema>;

/** GET /tenants/:tenantId/deployments/:id/logs */
export const deploymentLogsSchema = z.object({
  podName: z.string(),
  lines: z.array(deploymentLogLineSchema),
  terminationReason: z.string().nullable(),
  tailLines: z.number(),
});
export type DeploymentLogs = z.infer<typeof deploymentLogsSchema>;
