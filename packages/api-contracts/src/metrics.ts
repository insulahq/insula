import { z } from 'zod';

// ─── Input Schemas ───────────────────────────────────────────────────────────

export const metricsQuerySchema = z.object({
  period: z.enum(['24h', '7d', '30d']).default('24h'),
  metric_type: z.enum(['cpu_cores', 'memory_gb', 'storage_gb', 'bandwidth_gb']).optional(),
});

// ─── Response Schemas ────────────────────────────────────────────────────────

export const metricAggregateSchema = z.object({
  avg: z.number(),
  max: z.number(),
  min: z.number(),
  count: z.number(),
  latest: z.number(),
});

export const metricsResponseSchema = z.object({
  tenant_id: z.string(),
  period: z.string(),
  since: z.string(),
  metrics: z.record(z.string(), metricAggregateSchema),
  data_points: z.number(),
});

// ─── Types ───────────────────────────────────────────────────────────────────

export type MetricsQuery = z.infer<typeof metricsQuerySchema>;
export type MetricAggregate = z.infer<typeof metricAggregateSchema>;
export type MetricsResponse = z.infer<typeof metricsResponseSchema>;

/** Free and total capacity of a server that takes tenant workloads. */
export const workerUsageResponseSchema = z.object({
  name: z.string(),
  displayName: z.string().nullable(),
  cpuMillicoresAllocatable: z.number().nullable(),
  cpuMillicoresUsed: z.number().nullable(),
  memoryBytesAllocatable: z.number().nullable(),
  memoryBytesUsed: z.number().nullable(),
  diskBytesTotal: z.number().nullable(),
  diskBytesFree: z.number().nullable(),
});
export type WorkerUsageResponse = z.infer<typeof workerUsageResponseSchema>;

/** Nullable on purpose: every reader has to decide what a missing reading shows. */
export const resourceMetricTripleSchema = z.object({
  inUse: z.number().nullable(),
  reserved: z.number().nullable(),
  available: z.number().nullable(),
});
export type ResourceMetricTriple = z.infer<typeof resourceMetricTripleSchema>;

export const tenantResourceMetricsSchema = z.object({
  tenantId: z.string(),
  cpu: resourceMetricTripleSchema,
  memory: resourceMetricTripleSchema,
  storage: resourceMetricTripleSchema,
  lastUpdatedAt: z.string(),
});
export type TenantResourceMetrics = z.infer<typeof tenantResourceMetricsSchema>;

export const deploymentLiveMetricsSchema = z.object({
  cpuUsed: z.number(),
  cpuRequest: z.string(),
  memoryUsedMi: z.number(),
  memoryRequest: z.string(),
  storageUsedBytes: z.number().optional(),
  storageUsedFormatted: z.string().optional(),
});
export type DeploymentLiveMetrics = z.infer<typeof deploymentLiveMetricsSchema>;
