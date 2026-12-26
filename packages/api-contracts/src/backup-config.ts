import { z } from 'zod';

// S3 bucket naming per AWS rules: 3-63 chars, lowercase letters, digits,
// dots, hyphens. No leading/trailing dot or hyphen. Rejected early so
// the user sees a clear error rather than an opaque HeadBucket 400 from
// the provider.
const s3BucketRegex = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
// http or https only. Rejects file://, s3://, bare hostnames etc. HeadBucket
// via @aws-sdk/tenant-s3 needs a full URL anyway; enforcing it at the
// contract makes tenant-side form validation stricter.
const httpUrl = z.string().url().refine(
  (v) => v.startsWith('http://') || v.startsWith('https://'),
  { message: 'must be http:// or https:// URL' },
);
// Access/secret length bands are from the S3 spec and cover AWS IAM,
// MinIO, Hetzner Object Storage, Wasabi, Backblaze B2 etc. 16..128 on the
// access key id is AWS's documented range; the secret is always base64-
// looking and generally 40-ish chars, but we allow up to 256 for future-
// proofing against providers that mint larger tokens.
const s3AccessKey = z.string()
  .min(16, { message: 's3_access_key must be at least 16 characters' })
  .max(128, { message: 's3_access_key must be at most 128 characters' })
  .regex(/^[A-Za-z0-9+/=_-]+$/, { message: 's3_access_key has invalid characters' });
const s3SecretKey = z.string()
  .min(1, { message: 's3_secret_key is required' })
  .max(256, { message: 's3_secret_key must be at most 256 characters' });
const s3Bucket = z.string()
  .min(3, { message: 's3_bucket must be 3-63 characters' })
  .max(63, { message: 's3_bucket must be 3-63 characters' })
  .regex(s3BucketRegex, {
    message: 's3_bucket must be lowercase letters/digits/dots/hyphens, not start or end with dot or hyphen',
  });

const sshConfigSchema = z.object({
  storage_type: z.literal('ssh'),
  name: z.string().min(1).max(255),
  ssh_host: z.string().min(1).max(255),
  ssh_port: z.number().int().min(1).max(65535).default(22),
  ssh_user: z.string().min(1).max(100),
  // Phase 12.5 follow-up: EITHER ssh_key OR ssh_password (or both) is
  // required. The .refine() below enforces that. Operators who don't
  // want to manage SSH keypairs can use password auth — many SFTP
  // services (Hetzner Storage Box, corporate file servers) support it.
  ssh_key: z.string().min(1).max(16384).optional(),
  ssh_password: z.string().min(1).max(512).optional(),
  ssh_path: z.string().min(1).max(500),
  enabled: z.boolean().default(true),
}).refine(
  (v) => Boolean(v.ssh_key || v.ssh_password),
  { message: 'ssh_key or ssh_password is required', path: ['ssh_key'] },
);

const s3ConfigSchema = z.object({
  storage_type: z.literal('s3'),
  name: z.string().min(1).max(255),
  s3_endpoint: httpUrl,
  s3_bucket: s3Bucket,
  s3_region: z.string().min(2).max(32).regex(/^[a-z0-9-]+$/, {
    message: 's3_region must be lowercase letters/digits/hyphens',
  }),
  s3_access_key: s3AccessKey,
  s3_secret_key: s3SecretKey,
  s3_prefix: z.string().max(255).optional(),
  // R-X17 follow-up (2026-05-21): path-style URLs (`endpoint/bucket/key`)
  // vs virtual-hosted (`bucket.endpoint/key`). True is correct for
  // Hetzner, Backblaze B2, Cloudflare R2, Wasabi, MinIO, Garage, Ceph RGW,
  // SeaweedFS, and most S3-compatible providers. Set to false ONLY for
  // AWS S3 with virtual-hosted addressing (newer AWS regions/buckets).
  s3_use_path_style: z.boolean().default(true),
  enabled: z.boolean().default(true),
});

// Phase 9: CIFS/SMB target. Hostname or IP, share name, credentials.
// Password is stored encrypted by the backend on insert; the rclone
// Job re-obscures it server-side before passing to rclone via env var.
const cifsConfigSchema = z.object({
  storage_type: z.literal('cifs'),
  name: z.string().min(1).max(255),
  cifs_host: z.string().min(1).max(255),
  cifs_port: z.number().int().min(1).max(65535).default(445),
  cifs_share: z.string().min(1).max(255),
  cifs_user: z.string().min(1).max(255),
  cifs_password: z.string().min(1).max(512),
  cifs_domain: z.string().max(255).optional(),
  cifs_path: z.string().max(500).optional(),
  enabled: z.boolean().default(true),
});

export const createBackupConfigSchema = z.discriminatedUnion('storage_type', [
  sshConfigSchema,
  s3ConfigSchema,
  cifsConfigSchema,
]);

export type CreateBackupConfigInput = z.infer<typeof createBackupConfigSchema>;

export const updateBackupConfigSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  ssh_host: z.string().optional(),
  ssh_port: z.number().int().min(1).max(65535).optional(),
  ssh_user: z.string().optional(),
  ssh_key: z.string().optional(),
  ssh_password: z.string().optional(),
  ssh_path: z.string().optional(),
  s3_endpoint: z.string().optional(),
  s3_bucket: z.string().optional(),
  s3_region: z.string().optional(),
  s3_access_key: z.string().optional(),
  s3_secret_key: z.string().optional(),
  s3_prefix: z.string().optional(),
  s3_use_path_style: z.boolean().optional(),
  // Phase 9: CIFS update fields.
  cifs_host: z.string().optional(),
  cifs_port: z.number().int().min(1).max(65535).optional(),
  cifs_share: z.string().optional(),
  cifs_user: z.string().optional(),
  cifs_password: z.string().optional(),
  cifs_domain: z.string().optional(),
  cifs_path: z.string().optional(),
  enabled: z.boolean().optional(),
});

export type UpdateBackupConfigInput = z.infer<typeof updateBackupConfigSchema>;

export const backupConfigResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  storageType: z.enum(['ssh', 's3', 'cifs']),
  sshHost: z.string().nullable(),
  sshPort: z.number().nullable(),
  sshUser: z.string().nullable(),
  sshPath: z.string().nullable(),
  s3Endpoint: z.string().nullable(),
  s3Bucket: z.string().nullable(),
  s3Region: z.string().nullable(),
  s3Prefix: z.string().nullable(),
  // DB column is NOT NULL DEFAULT true (migration 0021), so the
  // response is always boolean — never null. Front-ends can rely on
  // the value being present.
  s3UsePathStyle: z.boolean(),
  // Phase 9: CIFS fields (password redacted in responses).
  cifsHost: z.string().nullable(),
  cifsPort: z.number().nullable(),
  cifsShare: z.string().nullable(),
  cifsUser: z.string().nullable(),
  cifsDomain: z.string().nullable(),
  cifsPath: z.string().nullable(),
  enabled: z.number(),
  // Exactly one config per cluster may be active — the Longhorn reconciler
  // syncs this row to the BackupTarget CR + credentials Secret.
  active: z.boolean(),
  lastTestedAt: z.string().nullable(),
  lastTestStatus: z.string().nullable(),
  // Phase 10: last speedtest result. NULL until first run.
  lastSpeedtestAt: z.string().nullable(),
  lastSpeedtestUploadMbps: z.number().nullable(),
  lastSpeedtestDownloadMbps: z.number().nullable(),
  lastSpeedtestLatencyMs: z.number().nullable(),
  lastSpeedtestPayloadBytes: z.number().nullable(),
  lastSpeedtestError: z.string().nullable(),
  // DR safety flag (migration 0029). True = every platform-driven
  // write or delete against this target is refused with TARGET_FROZEN.
  // Flipped to false only via POST /admin/backup-configs/:id/mark-writable
  // after the operator confirms data integrity post-DR.
  readOnly: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// DR safety: dedicated request body for the mark-writable route. The
// generic update path intentionally does NOT accept read_only — flipping
// from frozen to writable requires the type-name confirmation + the
// integrity-acknowledgement boolean, both of which the generic PATCH
// flow would bypass.
export const markBackupTargetWritableSchema = z.object({
  // Operator must type the target's `name` to confirm. Server compares
  // case-sensitive strict-equal.
  confirmation: z.string().min(1),
  // Hard checkbox: "I have verified data integrity from this target."
  // Mirrors the language in the UI modal.
  acknowledgeIntegrity: z.literal(true),
});

export type MarkBackupTargetWritableInput = z.infer<typeof markBackupTargetWritableSchema>;
export type MarkBackupTargetWritableRequest = z.input<typeof markBackupTargetWritableSchema>;

export const markBackupTargetWritableResponseSchema = z.object({
  targetId: z.string(),
  targetName: z.string(),
  /**
   * One row per CNPG cluster whose WAL archive routes through this target. The
   * UI shows these, so the operator knows archiving resumed with the flag flip.
   */
  cnpgArchivingResumed: z.array(z.object({
    namespace: z.string(),
    clusterName: z.string(),
    wasAlreadyAttached: z.boolean(),
  })),
  /**
   * The target is bound to the `mail` class: the next reconciler tick
   * rematerializes the mail-restic Secret.
   */
  mailReconcilerTriggered: z.boolean(),
});
export type MarkBackupTargetWritableResponse = z.infer<typeof markBackupTargetWritableResponseSchema>;

export type BackupConfigResponse = z.infer<typeof backupConfigResponseSchema>;

// Phase 10: speedtest request + response. Payload defaults to 100 MB
// — operator may override for quick (10 MB) or thorough (1 GB) tests.
export const speedtestInputSchema = z.object({
  payloadBytes: z.number().int().min(1_048_576).max(1_073_741_824).default(104_857_600), // 1 MB - 1 GB; default 100 MB
});
export type SpeedtestInput = z.infer<typeof speedtestInputSchema>;

export const speedtestResultSchema = z.object({
  targetId: z.string(),
  targetName: z.string(),
  payloadBytes: z.number(),
  uploadMbps: z.number().nullable(),
  downloadMbps: z.number().nullable(),
  latencyMs: z.number().int().nullable(),
  durationSeconds: z.number().int().nullable(),
  taskId: z.string().uuid().nullable(),
  operationId: z.string().nullable(),
  ok: z.boolean(),
  error: z.string().nullable(),
  completedAt: z.string().nullable(),
});
export type SpeedtestResult = z.infer<typeof speedtestResultSchema>;

/** Answer of the connection test, for a stored target and for a draft. */
export const backupTargetTestResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number(),
  error: z.object({
    code: z.string(),
    message: z.string(),
  }).optional(),
});
export type BackupTargetTestResponse = z.infer<typeof backupTargetTestResponseSchema>;
