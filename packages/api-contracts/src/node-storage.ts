import { z } from 'zod';

export const nodeDiskInfoSchema = z.object({
  diskKey: z.string(),
  path: z.string(),
  allowScheduling: z.boolean(),
  tags: z.array(z.string()),
  storageMaximum: z.number(),
  storageScheduled: z.number(),
  storageReserved: z.number(),
  storageAvailable: z.number(),
  freeToSchedule: z.number(),
  /** The part of storageReserved that is mail data on the disk's filesystem. */
  mailReservedBytes: z.number().optional(),
});
export type NodeDiskInfo = z.infer<typeof nodeDiskInfoSchema>;

export const nodeStorageResponseSchema = z.object({
  nodeName: z.string(),
  disks: z.array(nodeDiskInfoSchema),
});
export type NodeStorageResponse = z.infer<typeof nodeStorageResponseSchema>;

export const platformStorageInventorySchema = z.object({
  available: z.boolean(),
  message: z.string().optional(),
  nodes: z.object({
    total: z.number(),
    ready: z.number(),
    schedulable: z.number(),
  }),
  volumes: z.object({
    total: z.number(),
    attached: z.number(),
    degraded: z.number(),
    capacityBytes: z.number(),
    allocatedBytes: z.number(),
  }),
  orphaned: z.object({
    count: z.number(),
    totalBytes: z.number(),
  }),
  backupTarget: z.object({
    url: z.string(),
    available: z.boolean(),
    message: z.string(),
  }),
});
export type PlatformStorageInventory = z.infer<typeof platformStorageInventorySchema>;
