import { z } from 'zod';

export const activeSessionSchema = z.object({
  id: z.string(),
  userId: z.string(),
  panel: z.enum(['admin', 'tenant']),
  tenantId: z.string().nullable(),
  userAgent: z.string().nullable(),
  ipAddress: z.string().nullable(),
  issuedAt: z.string(),
  expiresAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type ActiveSession = z.infer<typeof activeSessionSchema>;

export const activeSessionsResponseSchema = z.object({
  sessions: z.array(activeSessionSchema),
});
export type ActiveSessionsResponse = z.infer<typeof activeSessionsResponseSchema>;

export const ownSessionsResponseSchema = z.object({
  sessions: z.array(activeSessionSchema),
  currentSessionId: z.string().nullable(),
});
export type OwnSessionsResponse = z.infer<typeof ownSessionsResponseSchema>;
