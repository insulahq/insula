import { z } from 'zod';

export const healthServiceSchema = z.object({
  name: z.string(),
  status: z.enum(['ok', 'error', 'degraded']),
  /** Absent for a service that has no connection to time. */
  latencyMs: z.number().optional(),
  message: z.string().optional(),
});

export type HealthService = z.infer<typeof healthServiceSchema>;

export const healthResponseSchema = z.object({
  overall: z.enum(['healthy', 'degraded', 'unhealthy']),
  services: z.array(healthServiceSchema),
  checkedAt: z.string(),
});

export const platformStatusSchema = z.object({
  status: z.enum(['healthy', 'degraded', 'unhealthy']),
  timestamp: z.string(),
  version: z.string(),
  services: z.object({
    kubernetes: healthServiceSchema.shape.status,
    redis: healthServiceSchema.shape.status,
    database: healthServiceSchema.shape.status,
  }),
});
/** GET /admin/status */
export type PlatformStatus = z.infer<typeof platformStatusSchema>;

export type HealthResponse = z.infer<typeof healthResponseSchema>;
