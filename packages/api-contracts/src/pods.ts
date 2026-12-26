import { z } from 'zod';

/** Every pod of the cluster with what its state means: GET /admin/pods. */
export const podEntrySchema = z.object({
  name: z.string(),
  namespace: z.string(),
  phase: z.string(),
  classification: z.enum(['running', 'not_ready', 'pending', 'completed', 'failed', 'orphaned', 'unknown']),
  /** In a tenant namespace that no tenant row names. */
  isOrphaned: z.boolean(),
  ready: z.boolean(),
  restarts: z.number(),
  waitingReason: z.string().nullable(),
  node: z.string().nullable(),
  age: z.string().nullable(),
});
export type PodEntry = z.infer<typeof podEntrySchema>;

export const podCapacitySchema = z.object({
  total: z.number(),
  allocatable: z.number(),
  used: z.number(),
});
export type PodCapacity = z.infer<typeof podCapacitySchema>;

export const podsResponseSchema = z.object({
  capacity: podCapacitySchema,
  pods: z.array(podEntrySchema),
});
export type PodsResponse = z.infer<typeof podsResponseSchema>;
