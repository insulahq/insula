import { z } from 'zod';

/**
 * Operator-facing envelope a lifecycle hook returns on failure /
 * partial-success. Backend writes this into
 * tenant_lifecycle_hook_runs.last_error verbatim; frontend renders
 * each field via the lifecycle progress UI.
 *
 * Same shape as the broader OperatorError envelope but narrower —
 * lifecycle hooks don't carry HTTP-status / code metadata since
 * they're not direct request handlers.
 */
export const lifecycleHookErrorEnvelopeSchema = z.object({
  /** One-line headline. Mandatory. */
  title: z.string(),
  /** Sentence-or-two human-readable detail. */
  detail: z.string().optional(),
  /** Step-by-step suggestions the operator can follow. */
  remediation: z.array(z.string()).optional(),
  /** Raw error/stack — surfaced behind a "show raw" expander. */
  raw: z.string().optional(),
});
export type LifecycleHookErrorEnvelope = z.infer<typeof lifecycleHookErrorEnvelopeSchema>;

/** One status change of a tenant: active, suspended, archived, restored, deleted. */
export const lifecycleTransitionSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  transitionKind: z.enum(['active', 'suspended', 'archived', 'restored', 'deleted']),
  fromStatus: z.string().nullable(),
  toStatus: z.string(),
  triggeredByUserId: z.string().nullable(),
  state: z.enum(['running', 'completed', 'failed_partial', 'failed_blocking']),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  namespace: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
});
export type LifecycleTransition = z.infer<typeof lifecycleTransitionSchema>;

/** One hook of a transition, with how often it was tried. */
export const lifecycleHookRunSchema = z.object({
  id: z.string(),
  transitionId: z.string(),
  hookName: z.string(),
  hookOrder: z.number(),
  /** What a failure does to the transition. */
  blocking: z.enum(['abort', 'continue']),
  state: z.enum(['pending', 'running', 'ok', 'noop', 'failed']),
  attempts: z.number(),
  maxAttempts: z.number(),
  lastError: lifecycleHookErrorEnvelopeSchema.nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
});
export type LifecycleHookRun = z.infer<typeof lifecycleHookRunSchema>;

export const lifecycleTransitionsResponseSchema = z.object({
  transitions: z.array(lifecycleTransitionSchema),
  /** By transition id. */
  hookRuns: z.record(z.string(), z.array(lifecycleHookRunSchema)),
});
export type LifecycleTransitionsResponse = z.infer<typeof lifecycleTransitionsResponseSchema>;

export const lifecycleBulkOpResponseSchema = lifecycleTransitionsResponseSchema.extend({ bulkOpId: z.string() });
export type LifecycleBulkOpResponse = z.infer<typeof lifecycleBulkOpResponseSchema>;
