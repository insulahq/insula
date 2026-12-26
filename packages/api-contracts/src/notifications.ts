import { z } from 'zod';

export const notificationResponseSchema = z.object({
  id: z.string(),
  userId: z.string(),
  type: z.enum(['info', 'warning', 'error', 'success']),
  title: z.string(),
  message: z.string(),
  resourceType: z.string().nullable(),
  resourceId: z.string().nullable(),
  /** 0 or 1, an integer column: compare with `=== 0`, not by truthiness. */
  isRead: z.number(),
  readAt: z.string().nullable(),
  createdAt: z.string(),
  /** In-app page the notification opens when clicked (server-resolved from the
   *  category). Null for the legacy family, which has no specific landing page. */
  actionPath: z.string().nullable(),
  /** Every destination this notification offers, primary first: one alert can
   *  concern both a tenant and a subsystem page. */
  links: z.array(z.object({
    text: z.string(),
    path: z.string(),
    style: z.enum(['primary', 'secondary']),
  })).optional(),
});

export type NotificationResponse = z.infer<typeof notificationResponseSchema>;

export const markNotificationsReadSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(100),
});

export type MarkNotificationsReadInput = z.infer<typeof markNotificationsReadSchema>;

export const unreadCountResponseSchema = z.object({
  count: z.number(),
});

export type UnreadCountResponse = z.infer<typeof unreadCountResponseSchema>;
