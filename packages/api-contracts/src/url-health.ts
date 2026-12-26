import { z } from 'zod';

export const urlDnsStatusSchema = z.enum(['resolved', 'unresolved', 'timeout', 'error', 'not-configured']);
export type UrlDnsStatus = z.infer<typeof urlDnsStatusSchema>;

export const urlSslStatusSchema = z.enum(['ready', 'pending', 'failed', 'missing', 'unknown', 'not-configured']);
export type UrlSslStatus = z.infer<typeof urlSslStatusSchema>;

export const panelUrlHealthSchema = z.object({
  host: z.string().nullable(),
  dns: z.object({
    status: urlDnsStatusSchema,
    addresses: z.array(z.string()).optional(),
    reason: z.string().optional(),
  }),
  ssl: z.object({
    status: urlSslStatusSchema,
    reason: z.string().nullable().optional(),
    secretName: z.string().optional(),
    notAfter: z.string().nullable().optional(),
    daysUntilExpiry: z.number().optional(),
    expiringSoon: z.boolean().optional(),
  }),
  checkedAt: z.string(),
});
export type PanelUrlHealth = z.infer<typeof panelUrlHealthSchema>;

export const urlHealthResponseSchema = z.object({
  admin: panelUrlHealthSchema,
  tenant: panelUrlHealthSchema,
});
export type UrlHealthResponse = z.infer<typeof urlHealthResponseSchema>;
