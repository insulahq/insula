import { z } from 'zod';

export const auditLogEntrySchema = z.object({
  id: z.string(),
  tenantId: z.string().nullable(),
  actionType: z.string(),
  resourceType: z.string(),
  resourceId: z.string().nullable(),
  actorId: z.string(),
  actorType: z.enum(['user', 'system', 'webhook']),
  httpMethod: z.string().nullable(),
  httpPath: z.string().nullable(),
  httpStatus: z.number().nullable(),
  changes: z.record(z.string(), z.unknown()).nullable(),
  ipAddress: z.string().nullable(),
  createdAt: z.string(),
});
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;
