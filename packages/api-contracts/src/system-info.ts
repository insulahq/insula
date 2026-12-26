import { z } from 'zod';

export const systemInfoResponseSchema = z.object({
  platformName: z.string(),
  supportEmail: z.string().nullable(),
  supportUrl: z.string().nullable(),
  adminPanelUrl: z.string().nullable(),
  tenantPanelUrl: z.string().nullable(),
  // ISO 4217 currency code used for any monetary amount display.
  currency: z.string(),
  // Platform timezone (IANA). Scheduled tasks with no zone of their own are
  // read on this clock.
  timezone: z.string().optional(),
});
export type SystemInfoResponse = z.infer<typeof systemInfoResponseSchema>;

/** The platform-api pod that answered: its version, branch and server. */
export const runtimeInfoResponseSchema = z.object({
  version: z.string(),
  branch: z.string().nullable(),
  node: z.string().nullable(),
  pod: z.string().nullable(),
  environment: z.string().nullable(),
});
export type RuntimeInfoResponse = z.infer<typeof runtimeInfoResponseSchema>;
