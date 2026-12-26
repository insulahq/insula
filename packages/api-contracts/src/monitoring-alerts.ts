import { z } from 'zod';

/** A row the SLO evaluator writes when a monitoring rule breaches its threshold. */
export const monitoringAlertSchema = z.object({
  ruleId: z.string(),
  /** Stable per-object key within the rule ('' for platform-wide rules). */
  subjectKey: z.string().optional(),
  /** Human-readable object, e.g. `certificate=wildcard-tls namespace=tenant-acme`. */
  subject: z.string().nullable().optional(),
  /** Raw labels behind `subject`. */
  subjectLabels: z.record(z.string(), z.string()).optional(),
  state: z.string(),
  severity: z.string(),
  since: z.string().nullable(),
  lastValue: z.number().nullable(),
  lastNotifiedAt: z.string().nullable(),
  lastEvaluatedAt: z.string().nullable(),
});
export type MonitoringAlert = z.infer<typeof monitoringAlertSchema>;
