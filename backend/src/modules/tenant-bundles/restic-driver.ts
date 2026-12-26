/**
 * Restic driver — Phase 1 of tenant-backup-v2 (ADR-047).
 *
 * Runs restic CLI on the platform-api side as a subprocess. The tenant
 * Job pipes its captured payload (a tar stream of the PVC contents,
 * possibly with a Maildir tree, plus a per-database SQL dump prepared
 * by the pre-capture hook) into platform-api via the existing HMAC-
 * authenticated upload route. From there, the byte stream is forwarded
 * straight into `restic backup --stdin` whose stdout we parse for the
 * snapshot id.
 *
 * Trust boundary:
 *   - Tenant Job is in tenant ns. Has tenant data. Has NO backup creds.
 *   - platform-api is in platform ns. Has backup creds. Spawns restic.
 *   - Backend store creds (S3 access key, SSH private key) materialise
 *     ONLY in this process. SSH keys are written to mode-0600 tmpfiles
 *     in `os.tmpdir()` and unlinked in a `finally`.
 *
 * Per-tenant isolation:
 *   - Repo URI is `<store>/restic-{component}/<tenantId>/`.
 *   - Repo password is HKDF-SHA256(PLATFORM_ENCRYPTION_KEY, info=
 *     `restic-tenant-${tenantId}`). Cryptographic isolation: even on
 *     misconfigured repo paths, restic refuses to open with the wrong
 *     password.
 *   - The HKDF lock vector is asserted in restic-driver.test.ts so a
 *     future refactor cannot drift from Phase 0's measurement.
 *
 * Concurrency:
 *   - In-process semaphore (default cap 4) bounds simultaneous restic
 *     spawns per pod. With a 1Gi platform-api limit and ~200MiB peak per
 *     restic process, 4 is the safe ceiling.
 *   - A cluster-wide cap (Postgres advisory locks) is implemented in
 *     global-inflight-gate.ts and composed at call sites; this module is
 *     only responsible for the per-pod gate.
 *
 * What this module does NOT do:
 *   - It does not own the upload HTTP route (see internal-upload-route).
 *   - It does not maintain DB rows (see orchestrator).
 *   - It does not derive the password's source key (the orchestrator
 *     reads `PLATFORM_ENCRYPTION_KEY` and passes it in).
 */

import { hkdfSync, randomBytes } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { Writable as WritableCtor } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { writeFile, unlink, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * Restic-bound view of a `backup_configurations` row. The orchestrator
 * decrypts the credential blobs before constructing this; this module
 * never sees the encrypted form.
 */
export type BackupTarget =
  | {
      readonly kind: 's3';
      readonly s3Endpoint: string;
      readonly s3Bucket: string;
      readonly s3Region?: string;
      /** Optional path segment between bucket and the per-tenant restic dir. */
      readonly s3Prefix?: string;
      readonly s3AccessKey: string;
      readonly s3SecretKey: string;
    }
  | {
      readonly kind: 'ssh';
      readonly sshHost: string;
      readonly sshPort: number;
      readonly sshUser: string;
      /** OpenSSH private key in PEM form. Written to a per-call tmpfile. */
      readonly sshKey: string;
      /** Base path on the SFTP server (relative to the user's chroot). */
      readonly sshPath: string;
    }
  | {
      readonly kind: 'hostpath';
      readonly hostPath: string;
    }
  | {
      // B9: bundle writes always go through the R-X20
      // shim's local S3 endpoint, regardless of the underlying upstream
      // protocol (S3/SFTP/CIFS/NFS). Live bench on staging measured the
      // shim path at 15.9 MiB/s vs restic native S3 at 10.4 MiB/s — the
      // shim's rclone serve s3 is hand-tuned (HTTP/1.1, --s3-disable-http2,
      // --s3-upload-concurrency 3, --buffer-size 1M) and outperforms
      // restic's default AWS SDK against Hetzner OS. Also covers
      // CIFS/NFS upstreams that tenant-bundles never supported natively.
      readonly kind: 'shim';
      /** S3 endpoint URL of the shim Service (in-cluster ClusterIP). */
      readonly endpoint: string;
      /** Shim's served bucket name = R-X shim class ('system' | 'tenant' | 'mail'). */
      readonly bucket: string;
      /** HKDF-derived shim ROOT access key (NOT the upstream's). */
      readonly accessKey: string;
      readonly secretKey: string;
    };

/**
 * The fixed set of components that are valid for restic-backed capture.
 * `config` and `secrets` stay full each run and never use restic, so
 * they are deliberately excluded.
 */
export type ResticComponent = 'files' | 'mailboxes' | 'databases';
const ALLOWED_COMPONENTS: ReadonlySet<string> = new Set<ResticComponent>(['files', 'mailboxes', 'databases']);

/** Permissive but bounded shape for tenantIds. The platform schema uses
 *  UUIDs / kebab-style IDs; this regex rejects path traversal and shell
 *  metacharacters defensively. */
const CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface ResticBackupResult {
  readonly snapshotId: string;
  readonly totalBytesProcessed: number;
  readonly totalFilesProcessed: number;
  /**
   * Bytes this snapshot actually ADDED to the repository, after dedup and
   * compression — restic's `data_added_packed`. Not to be confused with
   * `totalBytesProcessed`, which is the logical size of what was scanned.
   *
   * This is what makes a live repo size possible without paying for
   * `restic stats --mode raw-data`: summing it across snapshots tracks the
   * authoritative raw-data total to a rounding error (measured on restic
   * 0.18.1: 4,503,074 accumulated vs 4,502,582 measured — 0.011%). The
   * residual is pack-file framing that raw-data's blob sum excludes.
   *
   * 0 when the restic build predates `data_added_packed` (< 0.17) AND emits
   * no `data_added` either — callers must treat 0 as "no information", never
   * as "nothing was added".
   */
  readonly dataAddedPacked: number;
}

export interface RunResticBackupArgs {
  readonly target: BackupTarget;
  readonly tenantId: string;
  readonly component: ResticComponent;
  readonly passwordHex: string;
  readonly stdinFilename: string;
  /** Repository layout for THIS bundle. Omit → the historical split. */
  readonly layout?: ResticRepoLayout;
  readonly tags: ReadonlyArray<string>;
  readonly stdin: Readable;
  /** Per-pod concurrency gate. Defaults to a process-singleton (DEFAULT_SEM). */
  readonly semaphore?: ResticConcurrencySemaphore;
  /** Hard wall-clock ceiling. Default: 1 hour. Mitigates reviewer #8
   *  (semaphore-exhaustion if restic neither reads stdin nor exits). */
  readonly timeoutMs?: number;
  /**
   * Caller-supplied abort signal. When fired, the spawned restic
   * process is SIGKILL'd and `runResticBackup` rejects with
   * `restic backup aborted`. Used by the HTTP restic-stream route to
   * release pod resources when the tenant Job's PUT connection drops
   * — otherwise the spawn loiters waiting on stdin forever, holding
   * a semaphore slot + ~200 MiB of RSS per failed attempt.
   * (Staging: 5 stuck "running" backup_jobs each leaving a
   * zombie restic alive long enough to OOMKill the platform-api pod.)
   */
  readonly abortSignal?: AbortSignal;
  /**
   * Optional logger for stale-lock recovery. Passed as an OBJECT, never a
   * detached `log.warn` — pino's methods need their receiver.
   */
  readonly log?: { warn: (msg: string) => void };
}

const DEFAULT_BACKUP_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * A restic invocation that exited non-zero, carrying the pieces a caller needs
 * to CLASSIFY the failure rather than re-parse a formatted message.
 *
 * Why a class and not a formatted `new Error(...)`: stale-lock
 * recovery has to distinguish "the repo is locked" from "the password is wrong"
 * from "the endpoint is down", and unlocking the latter two would retry into the
 * same failure having hidden the real cause a second time. Reconstructing an
 * exit code out of a string is exactly the fragile parse this avoids.
 */
export class ResticCommandError extends Error {
  readonly exitCode: number;
  readonly stderr: string;
  /**
   * Set when a stale lock was found and cleared on the way out. The operation
   * still failed — but the repo is no longer wedged, so the next scheduled run
   * can succeed without a human. Surfaced so operator-facing logs can say that.
   */
  readonly lockCleared: boolean;

  constructor(label: string, exitCode: number, stderr: string, lockCleared = false) {
    super(`${label} exited ${exitCode}: ${stderr.trim()}`);
    this.name = 'ResticCommandError';
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.lockCleared = lockCleared;
  }
}


// ─── Password derivation ────────────────────────────────────────────────────

/**
 * Derive a per-tenant restic repo password from the platform
 * PLATFORM_ENCRYPTION_KEY using HKDF-SHA256.
 *
 * Lock vector (Phase 0 spike):
 *   key    = 0123…cdef (32 bytes hex)
 *   tenant = "fixture-tenant-001"
 *   ⇒ password = 3e161d93045adabc875c3004158fccfccdcd7c4c9159d13af1703d5df86e0fc4
 *
 * This is asserted in restic-driver.test.ts.
 */
export function deriveResticPassword(secretHex: string, tenantId: string): string {
  return hkdfHex(secretHex, `restic-tenant-${assertTenantId(tenantId)}`);
}

/**
 * Derive the per-tenant DR-recovery password from the cluster's
 * DR_RECOVERY_KEY (a separate 32-byte secret from
 * PLATFORM_ENCRYPTION_KEY). Phase 1.5 multi-region/DR.
 *
 * Region B reproduces this deterministically given DR_RECOVERY_KEY +
 * the source-region tenantId; that lets it open Region A's restic
 * repo via the secondary password added by `restic key add`. The
 * primary HKDF-over-OIDC password stays Region-A-only.
 *
 * Distinct info prefix prevents collision with the primary
 * derivation: even if an operator mistakenly uses the same key for
 * both, the resulting passwords differ.
 */
export function deriveDrRecoveryPassword(secretHex: string, tenantId: string): string {
  return hkdfHex(secretHex, `dr-recovery:${assertTenantId(tenantId)}`);
}

function hkdfHex(secretHex: string, info: string): string {
  if (typeof secretHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(secretHex)) {
    throw new Error('HKDF: key must be 32 bytes (64 hex chars)');
  }
  const secret = Buffer.from(secretHex, 'hex');
  // Salt is empty buffer per ADR-047 spec; matches Phase 0 spike.
  const out = hkdfSync('sha256', secret, Buffer.alloc(0), Buffer.from(info), 32);
  return Buffer.from(out).toString('hex');
}

function assertTenantId(tenantId: string): string {
  // Reviewer #1 HIGH: enforce the same CLIENT_ID_RE that the URI builder
  // uses, so derivation, repo path, and runtime guard all agree on the
  // valid id space. Otherwise a Phase 3 executor that parses tenant-id
  // from a snapshot tag could pass derivation but fail later — confusing.
  if (typeof tenantId !== 'string' || !CLIENT_ID_RE.test(tenantId)) {
    throw new Error(`tenantId '${String(tenantId).slice(0, 64)}' fails CLIENT_ID_RE`);
  }
  return tenantId;
}

// ─── Region id derivation (Phase 1.5) ───────────────────────────────────────

const REGION_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Derive the snapshot-tag region id from the platform DNS apex
 * (PLATFORM_BASE_DOMAIN). Slugified so the value is shell-safe in
 * any context that consumes the tag (CLI args, SQL LIKE, URL paths).
 *
 * Operator may override via `tenant_backup_v2_settings.region_id_override`
 * if the auto-derived value collides with another cluster sharing the
 * same domain.
 */
export function deriveRegionId(domain: string, override?: string): string {
  if (override) {
    if (!REGION_ID_RE.test(override)) {
      throw new Error(
        `deriveRegionId: override '${override}' must match ${REGION_ID_RE.source}`,
      );
    }
    return override;
  }
  const slug = domain.toLowerCase().replace(/\./g, '-');
  if (!REGION_ID_RE.test(slug)) {
    throw new Error(
      `deriveRegionId: derived '${slug}' from domain '${domain}' is not a valid region id`,
    );
  }
  return slug;
}

// ─── Snapshot tag schema (Phase 1.5) ────────────────────────────────────────

/**
 * Bumps when the on-store snapshot tag layout or restore-side
 * interpretation changes in a way that requires migration. Read-side
 * code refuses to restore a snapshot whose `bundle-version=` exceeds
 * this constant (forward-incompat).
 */
export const BUNDLE_SCHEMA_VERSION = 2;

/** Restic tag values must avoid whitespace and shell metacharacters.
 *  Reviewer #6 MEDIUM: include `+` so semver build metadata
 *  (e.g. 1.2.3+build.456) does not silently fail at backup time. */
const TAG_VALUE_RE = /^[A-Za-z0-9._@+/-]+$/;
/** Format-checked, used to reject argv-flag-injection-style values
 *  in tag filters and key labels (reviewer #3, #5). The leading-char
 *  guard rejects '--rm' and similar that would be parsed as an argv
 *  flag if argv parsing ever changed in restic. */
const TAG_FILTER_RE = /^[A-Za-z0-9_][A-Za-z0-9._@+=/-]{0,254}$/;
const LABEL_RE = /^[A-Za-z0-9_][A-Za-z0-9._@/-]{0,254}$/;
/** Absolute path with no `..` segments. Used for runResticRestore
 *  targetDir + includes (reviewer #4). */
const ABS_PATH_RE = /^\/(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]*$/;

export interface SnapshotTagInputs {
  readonly bundleId: string;
  readonly tenantId: string;
  readonly tenantSlug: string;
  readonly component: ResticComponent;
  readonly regionId: string;
  readonly platformVersion: string;
}

export function buildSnapshotTags(inputs: SnapshotTagInputs): string[] {
  const fields: ReadonlyArray<readonly [string, string]> = [
    ['bundle-version', String(BUNDLE_SCHEMA_VERSION)],
    ['platform-version', inputs.platformVersion],
    ['region', inputs.regionId],
    ['tenant-id', inputs.tenantId],
    ['tenant-slug', inputs.tenantSlug],
    ['bundle-id', inputs.bundleId],
    ['component', inputs.component],
  ];
  for (const [k, v] of fields) {
    if (typeof v !== 'string' || v.length === 0 || v.length > 255) {
      throw new Error(`buildSnapshotTags: empty or oversized value for '${k}'`);
    }
    if (!TAG_VALUE_RE.test(v)) {
      throw new Error(`buildSnapshotTags: tag value for '${k}' contains disallowed characters`);
    }
  }
  if (!ALLOWED_COMPONENTS.has(inputs.component)) {
    throw new Error(`buildSnapshotTags: invalid component '${inputs.component}'`);
  }
  return fields.map(([k, v]) => `${k}=${v}`);
}

// ─── Repo URI builder ───────────────────────────────────────────────────────

/**
 * Which repository layout a bundle's snapshots live in (ADR-061).
 *
 *   'per-component'  `restic-files/<tenantId>` + `restic-mailboxes/<tenantId>`
 *                    — the historical split. Every bundle written before the
 *                    merge is here, and stays here for its whole life.
 *   'per-tenant'     `restic/<tenantId>` — one repository holding every
 *                    component, with the bundle identified by its `bundle-id=`
 *                    tag.
 *
 * ABSENT MEANS 'per-component'. That is what makes the migration a no-op for
 * existing data: no backfill, no rewrite, and a bundle row or meta.json that
 * predates the field resolves to exactly the repository it was written to.
 */
export type ResticRepoLayout = 'per-component' | 'per-tenant';

export const DEFAULT_REPO_LAYOUT: ResticRepoLayout = 'per-component';

/** Path segment for a tenant's repo under the given layout. */
function repoPathSegments(
  tenantId: string,
  component: ResticComponent,
  layout: ResticRepoLayout,
): string {
  return layout === 'per-tenant'
    ? `restic/${tenantId}`
    : `restic-${component}/${tenantId}`;
}

export function buildResticRepoUri(
  target: BackupTarget,
  tenantId: string,
  component: ResticComponent,
  layout: ResticRepoLayout = DEFAULT_REPO_LAYOUT,
): string {
  if (!ALLOWED_COMPONENTS.has(component)) {
    throw new Error(`buildResticRepoUri: invalid component '${component}'`);
  }
  if (!CLIENT_ID_RE.test(tenantId)) {
    throw new Error(`buildResticRepoUri: invalid tenantId '${tenantId}'`);
  }
  if (layout !== 'per-component' && layout !== 'per-tenant') {
    // A typo'd layout must never silently fall back to the other repository —
    // that reads as "the backup is gone".
    throw new Error(`buildResticRepoUri: invalid layout '${String(layout)}'`);
  }
  const tail = repoPathSegments(tenantId, component, layout);
  switch (target.kind) {
    case 's3': {
      const prefix = (target.s3Prefix ?? '').replace(/^\/+|\/+$/g, '');
      const segments = [target.s3Endpoint.replace(/\/$/, ''), target.s3Bucket];
      if (prefix) segments.push(prefix);
      segments.push(tail);
      return `s3:${segments.join('/')}`;
    }
    case 'ssh': {
      const path = target.sshPath.replace(/^\/+|\/+$/g, '');
      const full = path ? `${path}/${tail}` : tail;
      return `sftp:${target.sshUser}@${target.sshHost}:${full}`;
    }
    case 'hostpath': {
      const root = target.hostPath.replace(/\/$/, '');
      return `${root}/${tail}`;
    }
    case 'shim': {
      // s3:http://backup-rclone-shim.platform.svc.cluster.local:9000/<class>/restic-<component>/<tenantId>
      // The shim's `combined:` remote routes <class> to whichever
      // upstream the operator bound (S3/SFTP/CIFS/NFS).
      const ep = target.endpoint.replace(/\/$/, '');
      return `s3:${ep}/${target.bucket}/${tail}`;
    }
  }
}

// ─── Env builder ────────────────────────────────────────────────────────────

/**
 * Build the env subset that gets passed to the restic subprocess for a
 * given target. RESTIC_PASSWORD is added by the spawn helper; this
 * function only handles backend-specific creds.
 */
export function buildResticEnv(target: BackupTarget): Record<string, string> {
  switch (target.kind) {
    case 's3':
      return {
        AWS_ACCESS_KEY_ID: target.s3AccessKey,
        AWS_SECRET_ACCESS_KEY: target.s3SecretKey,
        ...(target.s3Region ? { AWS_DEFAULT_REGION: target.s3Region } : {}),
      };
    case 'ssh':
    case 'hostpath':
      return {};
    case 'shim':
      return {
        AWS_ACCESS_KEY_ID: target.accessKey,
        AWS_SECRET_ACCESS_KEY: target.secretKey,
        // The shim is path-style; restic's S3 backend defaults to
        // virtual-hosted addressing unless told otherwise. The shim's
        // endpoint is a flat ClusterIP DNS name, so path-style is
        // mandatory.
        AWS_DEFAULT_REGION: 'us-east-1',
      };
  }
}

// ─── Concurrency semaphore ──────────────────────────────────────────────────

export class ResticConcurrencySemaphore {
  private readonly cap: number;
  private inFlight = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(cap: number) {
    if (!Number.isFinite(cap) || cap < 1) {
      throw new Error('ResticConcurrencySemaphore: cap must be a positive integer');
    }
    this.cap = Math.floor(cap);
  }

  async acquire(): Promise<() => void> {
    if (this.inFlight < this.cap) {
      this.inFlight += 1;
      return () => this.release();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.inFlight += 1;
        resolve(() => this.release());
      });
    });
  }

  private release(): void {
    this.inFlight -= 1;
    const next = this.waiters.shift();
    if (next) next();
  }
}

// 2 concurrent restic processes per platform-api pod. Combined with
// `s3.connections=5 × pack-size=64MiB = 320 MiB pack-buffer envelope`
// per restic, this caps the per-pod pack-buffer ceiling at 640 MiB —
// well inside the 2 GiB pod limit alongside restic's ~200 MiB working
// set plus the ~170 MiB ambient platform-api workload. 3 replicas × 2
// per-pod = 6 cluster-wide upper bound; the pg-advisory cluster gate
// (see cluster-concurrency.ts) lands a tighter cluster-wide cap at 4
// to bound Hetzner S3 request pressure regardless of replica count.
const DEFAULT_CAP = Math.max(1, Number.parseInt(process.env.TENANT_BUNDLES_MAX_CONCURRENT_RESTIC ?? '2', 10) || 2);
const DEFAULT_SEM = new ResticConcurrencySemaphore(DEFAULT_CAP);

// ─── Spawn shim (overridable for tests) ─────────────────────────────────────

/** Subset of ChildProcess we rely on. */
export interface ResticChildLike {
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly stdin: Pick<Writable, 'write' | 'end' | 'on'>;
  on(event: 'exit' | 'close', cb: (code: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type ResticSpawn = (
  bin: string,
  args: ReadonlyArray<string>,
  opts: { env?: Record<string, string> },
) => ResticChildLike;

let spawnImpl: ResticSpawn | null = null;

/** Test hook — supply a fake spawn so unit tests can assert args/env. */
export function __setResticSpawnForTest(impl: ResticSpawn): void {
  spawnImpl = impl;
}
export function __resetResticSpawnForTest(): void {
  spawnImpl = null;
}

function spawnRestic(
  args: ReadonlyArray<string>,
  env: Record<string, string>,
): ResticChildLike {
  if (spawnImpl) return spawnImpl('restic', args, { env });
  // Real spawn — inherit just the env subset we built (no PATH inheritance
  // would break restic finding its libs, so we layer env on top of the
  // existing PATH). PATH-only inherit is used so unrelated env doesn't
  // leak into the subprocess.
  const child: ChildProcessWithoutNullStreams = nodeSpawn('restic', args as string[], {
    env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return child;
}

// ─── SSH key tmpfile lifecycle ──────────────────────────────────────────────

interface PreparedSftpEnv {
  readonly args: string[];
  readonly cleanup: () => Promise<void>;
}

/**
 * Materialise the SSH private key into a per-call tmpfile (mode 0600)
 * and return the `-o sftp.command=...` arg restic needs, plus a
 * cleanup hook the caller MUST invoke in a finally.
 *
 * The key value never appears on the argv. The argv reference is the
 * tmpfile path; the file is unlinked when cleanup runs.
 */
async function prepareSftpArgs(target: Extract<BackupTarget, { kind: 'ssh' }>): Promise<PreparedSftpEnv> {
  const dir = await mkdtemp(join(tmpdir(), 'restic-sftp-'));
  const keyPath = join(dir, 'id');
  await writeFile(keyPath, target.sshKey, { mode: 0o600 });
  // Reviewer #2 HIGH: every interpolation defensively shQuote'd. The
  // sftp.command string is passed to /bin/sh -c by SSH itself, so a
  // metacharacter in sshUser or sshHost would otherwise inject options
  // or commands. shQuote is a no-op on already-safe values.
  //
  // Phase 1 piece #10 perf: pin to the AES-NI hardware-accelerated
  // cipher (default cipher selection negotiates aes256-ctr which is
  // ~2× slower at our 5 GiB workload); disable SSH compression because
  // restic data is already chunked + encrypted (incompressible) and
  // CompressionLevel cycles waste CPU.
  const cmd =
    `ssh -i ${shQuote(keyPath)} -p ${shQuote(String(target.sshPort))} ` +
    `-c aes128-gcm@openssh.com ` +
    `-o Compression=no ` +
    `-o StrictHostKeyChecking=accept-new ` +
    `-o BatchMode=yes ` +
    `-o ServerAliveInterval=30 ` +
    `-s ${shQuote(`${target.sshUser}@${target.sshHost}`)} sftp`;
  const args = ['-o', `sftp.command=${cmd}`];
  return {
    args,
    cleanup: async () => {
      try {
        await unlink(keyPath);
      } catch {
        /* ignore */
      }
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

/** Single-quote a token for safe inclusion in a shell command. */
function shQuote(s: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Per-target restic options that maximize throughput while keeping the
 * per-process memory envelope predictable. Returns a flat `-o key=val …`
 * arg list.
 *
 * - **S3: `s3.connections=5`** (restic's default). Originally 10 in the
 *   first perf pass, but at our 64 MiB pack-size the worst-case
 *   in-flight pack buffer is `s3.connections × pack-size` per restic
 *   process — 5 × 64 = **320 MiB** vs. the old 10 × 64 = 640 MiB. Hetzner
 *   Object Storage doesn't reward >5 parallel uploads on objects this
 *   size; the throughput benefit was sub-linear past 4-5 in practice
 *   and the memory cost (a 1Gi platform-api pod OOMing at 2× concurrent
 *   captures) was outsized. 5 connections × 2 per-pod concurrent
 *   restic = **640 MiB pack-buffer ceiling per pod**, comfortable in
 *   our 2 GiB limit with ambient + restic working set.
 *
 * - SFTP: no restic-side options; the SSH-side cipher + compression
 *   tuning lives in `prepareSftpArgs` (the `sftp.command` value).
 *   Single SSH channel — concurrency is implicit.
 *
 * - hostpath: nothing to tune.
 */
function performanceOpts(target: BackupTarget): string[] {
  switch (target.kind) {
    case 's3':
      return ['-o', 's3.connections=5'];
    case 'shim':
      // The shim's rclone serve s3 handles its own upload concurrency
      // internally (--s3-upload-concurrency 3). Restic's own connection
      // pool is per-endpoint; one connection to the shim's ClusterIP is
      // sufficient since the shim multiplexes upstream connections.
      // Match the S3 setting for safety.
      return ['-o', 's3.connections=5'];
    case 'ssh':
    case 'hostpath':
      return [];
  }
}

// ─── Main entrypoint: runResticBackup ───────────────────────────────────────

/**
 * Spawn `restic backup --stdin` against the per-tenant repo. Pipes
 * `stdin` to the child. Returns the snapshot id parsed from the JSON
 * summary line on stdout.
 *
 * Caller is responsible for ensuring the repo has been initialised
 * (see initRepoIfMissing). Concurrency is gated by the caller-supplied
 * semaphore (defaults to a process-singleton).
 */
export async function runResticBackup(args: RunResticBackupArgs): Promise<ResticBackupResult> {
  if (!CLIENT_ID_RE.test(args.tenantId)) {
    throw new Error(`runResticBackup: invalid tenantId '${args.tenantId}'`);
  }
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const repoUri = buildResticRepoUri(args.target, args.tenantId, args.component, args.layout);
    const env = {
      ...buildResticEnv(args.target),
      RESTIC_PASSWORD: args.passwordHex,
    };

    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', repoUri);
    // Backend-specific perf flags (s3.connections, etc.). Must come
    // BEFORE the subcommand for restic to parse them.
    cliArgs.push(...performanceOpts(args.target));
    cliArgs.push('backup');
    cliArgs.push('--stdin');
    cliArgs.push('--stdin-filename', args.stdinFilename);
    cliArgs.push('--json');
    // Memory-bounded restic flags (Phase 1 piece #8 — staging measured
    // 389 MiB peak on 5 GiB stream; target <256 MiB):
    // - read-concurrency 1: single reader (no concurrent stdin makes sense)
    // - compression off: this is the LEGACY stdin path (a whole tar piped in
    //   from a Job). Both components now run restic in the Job and choose
    //   their own mode — `auto` for files and for mail. `off` is kept here
    //   only so an in-flight Job from an older image behaves exactly as it
    //   did; it is NOT restic's default, which is `auto` on a v2 repo.
    //   Dropping compression also keeps this path's working set ~80–120 MiB
    //   lower, which mattered when it carried whole-tenant streams.
    // - pack-size 64 (default 16): 4× fewer S3/SFTP round-trips per backup.
    //   Cuts restore wall-clock substantially (RTT-dominated). Memory cost
    //   is one in-flight pack buffer ≈ +48 MiB; still well under 256 MiB.
    cliArgs.push('--read-concurrency', '1');
    cliArgs.push('--compression', 'off');
    cliArgs.push('--pack-size', '64');
    for (const tag of args.tags) {
      cliArgs.push('--tag', tag);
    }

    // Phase 1 piece #7 staging fix: ensure repo is initialised before
    // first backup. `restic backup` exits non-zero if the repo doesn't
    // exist; that exit kills the spawned subprocess; the next stdin
    // write then emits EPIPE on a Socket with no listener and Node
    // crashes the entire platform-api process. Initialising up-front
    // is idempotent (restic init returns "config file already exists"
    // when present) and quick (~5s on first call, instant after).
    await ensureResticRepoInitialised({
      target: args.target,
      passwordHex: args.passwordHex,
      repoUri,
      // No database handle reaches this module (see the header
      // contract), and no live component uses this `--stdin` path any
      // more — `files` and `mailboxes` both run restic inside their own
      // capture Job and initialise via the serialised component path.
      // If this route is ever revived, thread a real serialiser in.
      serialise: NO_REPO_INIT_SERIALISATION,
    });

    const child = spawnRestic(cliArgs, env);

    // Phase 1 piece #11 — abort hook. When the route's HTTP request is
    // aborted (tenant Job crashed mid-PUT, platform-api gets ECONNRESET
    // from the upstream NIC, etc.), the caller fires args.abortSignal
    // and we SIGKILL the spawned restic so the semaphore slot + ~200
    // MiB RSS get released immediately. Without this, the spawn loiters
    // on stdin forever (the pipeline source is dead but the child has
    // no way to learn that) and accumulating zombies eventually OOM-kill
    // the pod. Staging showed 5 stuck "running" backup_jobs,
    // each leaving one such zombie.
    //
    // The source stream (args.stdin) is also destroyed — otherwise the
    // `pipeline(args.stdin, safeRestStdin)` Promise stays pending forever
    // because the source keeps producing chunks while the sink is gone,
    // and Promise.all([stdinPromise, exitPromise]) below would block on
    // it until the timeout. Destroying the source rejects the pipeline,
    // freeing the awaiter.
    const cancelSpawn = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore — child may already be gone */
      }
      try {
        (args.stdin as Readable).destroy?.(new Error('restic backup aborted'));
      } catch {
        /* ignore — source may already be ended */
      }
    };
    let abortListener: (() => void) | undefined;
    if (args.abortSignal) {
      if (args.abortSignal.aborted) {
        cancelSpawn();
      } else {
        abortListener = cancelSpawn;
        args.abortSignal.addEventListener('abort', abortListener, { once: true });
      }
    }

    // Phase 1 piece #7 OOM fix: pipe with proper backpressure.
    // The previous data-event listener didn't respect child.stdin's
    // returned-false from write() — chunks piled up in the writable
    // buffer faster than restic could consume them, growing memory
    // until pod OOM-killed(exit 137 on staging).
    //
    // node:stream/promises pipeline() handles backpressure end-to-end:
    // the source pauses when the destination signals it's full,
    // resumes on 'drain'. Memory stays bounded to the highWaterMark
    // (default 16 KiB).
    //
    // EPIPE: pipeline() forwards errors from either side; we wrap
    // restic's stdin in a Writable that swallows post-close EPIPE
    // (benign — restic's exit code is the real signal).
    const ericChildStdin = child.stdin as Writable;
    const safeRestStdin = new WritableCtor({
      // 256 KiB — fewer context switches at high throughput than the
      // 64 KiB default; still bounded so a stalled restic doesn't
      // accumulate a runaway buffer. Pairs with the 1 MiB tar chunk
      // size that the tenant Job's curl uses for its outbound side.
      highWaterMark: 256 * 1024,
      write(chunk, _enc, cb) {
        if (!ericChildStdin.writable) {
          // restic exited; drop the chunk. The exit watcher will
          // surface the underlying restic failure shortly.
          cb();
          return;
        }
        ericChildStdin.write(chunk, (err) => {
          if (err && (err as NodeJS.ErrnoException).code === 'EPIPE') {
            // benign — restic closed its end. Don't propagate.
            cb();
          } else {
            cb(err ?? undefined);
          }
        });
      },
      final(cb) {
        try {
          ericChildStdin.end();
        } catch {
          /* ignore */
        }
        cb();
      },
    });
    // Belt-and-braces: a direct EPIPE on child.stdin (e.g. between
    // the readable check and the write callback) still needs a
    // listener or Node throws unhandled.
    ericChildStdin.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'EPIPE') {
        // eslint-disable-next-line no-console
        console.warn(`[restic-driver] child stdin error: ${(err as Error).message}`);
      }
    });
    const stdinPromise: Promise<void> = pipeline(args.stdin, safeRestStdin).catch((err) => {
      // EPIPE through pipeline: treat as benign so the exit watcher
      // can surface restic's true exit code/stderr instead.
      if ((err as NodeJS.ErrnoException).code === 'EPIPE') return;
      // Abort path: cancelSpawn destroys the source with this exact
      // message so the pipeline can unblock. Swallow so the exit
      // watcher reports the SIGKILL, then the post-await check on
      // abortSignal.aborted throws the user-facing aborted error.
      if (err instanceof Error && /restic backup aborted/.test(err.message)) return;
      throw err;
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    child.stdout.on('data', (c: Buffer) => {
      stdoutBuf += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderrBuf += c.toString('utf8');
    });

    const exitPromise = new Promise<number>((resolveExit) => {
      const finish = (code: number | null) => resolveExit(code ?? 0);
      child.on('exit', finish);
      child.on('close', finish);
    });

    // Reviewer #8 MEDIUM: hard timeout. Without this, a stalled
    // restic (network black-hole to S3, lock contention, kernel pipe
    // back-pressure deadlock) would hold the per-pod semaphore slot
    // indefinitely. With cap=4, four such stalls halt every tenant
    // backup in this pod until restart.
    const timeoutMs = args.timeoutMs ?? DEFAULT_BACKUP_TIMEOUT_MS;
    let timeoutTimer: NodeJS.Timeout | undefined;
    const timeoutP = new Promise<{ kind: 'timeout' }>((resolveTimeout) => {
      timeoutTimer = setTimeout(() => resolveTimeout({ kind: 'timeout' }), timeoutMs);
    });

    try {
      const winner = await Promise.race([
        Promise.all([stdinPromise, exitPromise]).then(([_, code]) => ({ kind: 'done' as const, code })),
        timeoutP,
      ]);
      if (winner.kind === 'timeout') {
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        // Best-effort wait so the process unwinds before we return; do
        // NOT await indefinitely.
        await Promise.race([
          exitPromise,
          new Promise((res) => setTimeout(res, 5_000)),
        ]);
        throw new Error(
          `restic backup timed out after ${Math.round(timeoutMs / 1000)}s (tenantId=${args.tenantId} component=${args.component})`,
        );
      }
      if (args.abortSignal?.aborted) {
        // SIGKILL'd exit codes are reported as 137 on Linux, but the
        // exit watcher is generic. Throw a recognisable error so the
        // caller can map it to a 499/ABORTED HTTP response and the
        // orchestrator can record it as a transient failure rather
        // than a "real" restic crash.
        throw new Error('restic backup aborted (HTTP request cancelled)');
      }
      if (winner.code !== 0) {
        const failure = new ResticCommandError('restic backup', winner.code, stderrBuf.trim() || stdoutBuf.trim());
        if (isResticLockError(failure.exitCode, failure.stderr)) {
          await clearLockAndRethrow(
            {
              label: 'restic backup',
              unlock: { target: args.target, repoUri, passwordHex: args.passwordHex },
              log: args.log,
            },
            failure,
          );
        }
        throw failure;
      }
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (abortListener && args.abortSignal) {
        args.abortSignal.removeEventListener('abort', abortListener);
      }
      try {
        child.stdin.end();
      } catch {
        /* ignore — child may already be gone */
      }
    }

    // Parse last JSON summary line. restic emits one JSON object per line
    // when --json is passed; the summary line carries `message_type: summary`.
    const summary = parseResticSummary(stdoutBuf);
    if (!summary) {
      throw new Error(`restic backup: no summary in output: ${stdoutBuf.slice(0, 500)}`);
    }
    return summary;
  } finally {
    if (sftpCleanup) {
      await sftpCleanup();
    }
    release();
  }
}

function parseResticSummary(stdoutBuf: string): ResticBackupResult | null {
  // Walk lines bottom-up; the summary is typically the last JSON line.
  const lines = stdoutBuf.split('\n').filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.message_type === 'summary' && typeof obj.snapshot_id === 'string') {
        // `data_added_packed` is post-compression (restic >= 0.17); older
        // builds emit only the pre-compression `data_added`. Prefer the
        // packed figure, fall back, and never let a NaN through — a NaN here
        // would poison the accumulated repo total for good.
        const added = Number(obj.data_added_packed ?? obj.data_added ?? 0);
        return {
          snapshotId: String(obj.snapshot_id),
          totalBytesProcessed: Number(obj.total_bytes_processed ?? 0),
          totalFilesProcessed: Number(obj.total_files_processed ?? 0),
          dataAddedPacked: Number.isFinite(added) && added > 0 ? added : 0,
        };
      }
    } catch {
      // Ignore non-JSON lines (e.g. password prompt fallbacks).
    }
  }
  return null;
}

// ─── Restore (Phase 1.5) ────────────────────────────────────────────────────

const SNAPSHOT_ID_RE = /^[0-9a-f]{8,64}$/;

export interface RunResticRestoreArgs {
  readonly target: BackupTarget;
  readonly snapshotId: string;
  readonly passwordHex: string;
  readonly targetDir: string;
  readonly includes?: ReadonlyArray<string>;
  /** When true, passes --no-lock — required for read-only buckets and
   *  for cross-region external restores where Region B has no write
   *  access to Region A's lock keyspace. */
  readonly readOnly: boolean;
  readonly semaphore?: ResticConcurrencySemaphore;
}

/**
 * Passed to every `restic restore`: the SELinux label is not restored.
 *
 * A label belongs to the node a file is written on. Where SELinux is on, the
 * kernel sets one on every new file; where it is off, files have none. restic
 * restores extended attributes exactly, so a snapshot taken on a node of one
 * kind failed to restore on a node of the other. Where SELinux is on, restic
 * tried to remove the label the kernel had just set, which no process may do
 * (`xattr.LRemove … security.selinux: permission denied`); where it is off, it
 * tried to set one (`xattr.LSet … operation not permitted`). The data was
 * written either way, but restic exited non-zero and the restore counted as
 * failed. Needs restic 0.18 or newer. The same two words are written out in
 * the restores that are not built here (the mail and webmail init containers,
 * `images/tenant-backup-tools/archive-export.sh`,
 * `scripts/restore-mail-from-shim.sh`); `ci-restic-restore-selinux-check.sh`
 * holds them all to it.
 */
export const RESTIC_RESTORE_SKIP_SELINUX_LABEL = ['--exclude-xattr', 'security.selinux'] as const;

/**
 * Run `restic restore <snapshotId> --target <dir> [--include …]
 * [--no-lock]`. Used both for in-region restores (readOnly=false) and
 * cross-region read-only restores from external repos
 * (readOnly=true).
 */
export async function runResticRestore(args: RunResticRestoreArgs): Promise<void> {
  if (!SNAPSHOT_ID_RE.test(args.snapshotId)) {
    throw new Error(`runResticRestore: invalid snapshotId '${args.snapshotId}'`);
  }
  // Reviewer #4 MEDIUM: validate targetDir (must be an absolute path
  // without `..` segments) and every include path before they reach
  // restic argv. nodeSpawn protects against shell injection, but a
  // value like `--rm` would silently no-op (no matches) and a path
  // like `/` would let the restore overwrite the platform root.
  if (!ABS_PATH_RE.test(args.targetDir)) {
    throw new Error(`runResticRestore: invalid targetDir '${args.targetDir}'`);
  }
  for (const inc of args.includes ?? []) {
    if (!ABS_PATH_RE.test(inc)) {
      throw new Error(`runResticRestore: invalid include path '${inc}'`);
    }
  }
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const repoUriComponentScan = args.target;
    const repoUri = buildResticRepoUriForRestore(repoUriComponentScan, args.snapshotId);
    const env = {
      ...buildResticEnv(args.target),
      RESTIC_PASSWORD: args.passwordHex,
    };
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', repoUri);
    cliArgs.push(...performanceOpts(args.target));
    if (args.readOnly) cliArgs.push('--no-lock');
    cliArgs.push('restore', args.snapshotId);
    cliArgs.push('--target', args.targetDir);
    cliArgs.push(...RESTIC_RESTORE_SKIP_SELINUX_LABEL);
    // Restore parallelism for S3: controlled by `s3.connections=10`
    // (set in performanceOpts() above). For SFTP: bounded by the single
    // SSH channel restic opens. There is NO `--workers` flag on
    // `restic restore` in 0.18.x — the previous perf commit added one
    // mistakenly (against the staging restore pod:
    // `unknown flag: --workers`). Pack-file processing parallelism is
    // implicit inside restic.
    for (const inc of args.includes ?? []) {
      cliArgs.push('--include', inc);
    }
    cliArgs.push('--json');

    const child = spawnRestic(cliArgs, env);
    let stderrBuf = '';
    child.stderr.on('data', (c: Buffer) => {
      stderrBuf += c.toString('utf8');
    });
    // Drain stdout so the child doesn't block on pipe back-pressure.
    child.stdout.on('data', () => {
      /* drop */
    });
    const code = await new Promise<number>((resolve) => {
      const finish = (c: number | null) => resolve(c ?? 0);
      child.on('exit', finish);
      child.on('close', finish);
    });
    if (code !== 0) {
      throw new Error(`restic restore exited ${code}: ${stderrBuf.trim()}`);
    }
  } finally {
    if (sftpCleanup) await sftpCleanup();
    release();
  }
}

// ─── Dump a stored file as a stream (restore-into-PVC) ──────────────────────

const DUMP_PATH_RE = /^\/?[A-Za-z0-9._@+/-]+$/;

export interface RunResticDumpArgs {
  readonly target: BackupTarget;
  readonly tenantId: string;
  readonly component: ResticComponent;
  readonly snapshotId: string;
  /** Path of the file inside the restic snapshot to stream out. The
   *  files component stored its stdin under `--stdin-filename
   *  archive.tar`, so the canonical value is `/archive.tar`. */
  readonly dumpPath: string;
  readonly passwordHex: string;
  readonly semaphore?: ResticConcurrencySemaphore;
  /** Repository layout for THIS bundle. Omit → the historical split. */
  readonly layout?: ResticRepoLayout;
  /**
   * When set, `dumpPath` is a DIRECTORY and restic emits it as an archive
   * stream instead of a single file's bytes. Used by the data export, which
   * has to reproduce a component that exists only as a restic snapshot
   * (ADR-061) without staging it on the API pod.
   */
  readonly archive?: 'tar' | 'zip';
}

/**
 * Stream `restic dump <snapshotId> <dumpPath>` to the caller as a
 * Readable — the inverse of `runResticBackup --stdin --stdin-filename`.
 * Reconstructs the original tar byte-for-byte from the per-tenant repo
 * WITHOUT materialising it on disk (restic streams pack files as it
 * walks the tree, so platform-api memory stays bounded regardless of
 * archive size). Used by the files restore-into-PVC path: a tenant-
 * namespace Job curls the platform-api endpoint that pipes this stream
 * and untars it into the (freshly recreated) PVC.
 *
 * IMPORTANT: this is the repo-correct restore primitive for the shim/
 * per-tenant restic layout. `buildResticRepoUriForRestore` deliberately
 * drops the `restic-<component>/<tenantId>` subpath for shim targets, so
 * we build the full per-tenant URI here via `buildResticRepoUri`.
 *
 * The per-pod restic semaphore is held for the whole dump and released
 * when the child exits OR the consumer abandons the stream (HTTP client
 * disconnect → reply stream 'close' → child killed). `--no-lock` because
 * dump is read-only and we never want a stale lock from a prior crashed
 * dump to block a restore.
 */
export async function runResticDump(args: RunResticDumpArgs): Promise<Readable> {
  if (!SNAPSHOT_ID_RE.test(args.snapshotId)) {
    throw new Error(`runResticDump: invalid snapshotId '${args.snapshotId}'`);
  }
  // Reject traversal explicitly — the char-class alone admits `..`
  // segments. Today dumpPath is hardcoded '/archive.tar' server-side, but
  // a future caller must not be able to dump an arbitrary tree path.
  if (!DUMP_PATH_RE.test(args.dumpPath) || args.dumpPath.split('/').includes('..')) {
    throw new Error(`runResticDump: invalid dumpPath '${args.dumpPath}'`);
  }
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let released = false;
  const releaseOnce = (): void => {
    if (!released) {
      released = true;
      release();
    }
  };
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const repoUri = buildResticRepoUri(args.target, args.tenantId, args.component, args.layout);
    const env = {
      ...buildResticEnv(args.target),
      RESTIC_PASSWORD: args.passwordHex,
    };
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', repoUri);
    cliArgs.push(...performanceOpts(args.target));
    cliArgs.push('--no-lock');
    cliArgs.push('dump');
    if (args.archive) cliArgs.push('--archive', args.archive);
    cliArgs.push(args.snapshotId, args.dumpPath);

    const child = spawnRestic(cliArgs, env);
    let stderrBuf = '';
    child.stderr.on('data', (c: Buffer) => {
      stderrBuf += c.toString('utf8');
      // Bound the buffer — a runaway restic could otherwise grow it
      // unbounded while the consumer drains stdout slowly.
      if (stderrBuf.length > 64 * 1024) stderrBuf = stderrBuf.slice(-64 * 1024);
    });
    const stream = child.stdout;
    // Guard listener: avoids an 'unhandled error' crash if we destroy the
    // stream. The async-iterator/Fastify consumer attaches its OWN error
    // listener, so it still observes the failure.
    stream.on('error', () => { /* surfaced to the consumer's own listener */ });

    // First-byte gate (CRITICAL for a destructive restore): a restic
    // failure (repo unreachable, snapshot missing, wrong password) exits
    // NON-ZERO with EMPTY stdout. If we returned the stream immediately,
    // Fastify would send a clean 200 + empty body and the restore Job
    // would untar NOTHING into the PVC — silent data loss on a shrink. So
    // resolve only after the first byte; on an early non-zero exit,
    // REJECT (→ route 5xx → the Job's curl fails loud). A clean exit(0)
    // with no bytes is a genuinely empty archive → resolve empty.
    let settled = false;
    let resolveGate!: (s: Readable) => void;
    let rejectGate!: (e: Error) => void;
    const gate = new Promise<Readable>((res, rej) => { resolveGate = res; rejectGate = rej; });

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      settled = true;
      stream.removeListener('data', onData);
      stream.pause();
      stream.unshift(chunk);
      resolveGate(stream);
    };
    stream.on('data', onData);

    let childExited = false;
    child.on('exit', (code) => {
      // Teardown: release the per-pod restic slot + ssh tmpfile.
      childExited = true;
      if (sftpCleanup) void sftpCleanup();
      releaseOnce();
      if (!settled) {
        settled = true;
        stream.removeListener('data', onData);
        if (code === 0) resolveGate(stream); // clean, empty archive
        else rejectGate(new Error(`restic dump exited ${code}: ${stderrBuf.trim()}`));
      } else if (code !== 0 && !stream.destroyed) {
        // Post-resolve mid-stream failure → surface to the consumer so
        // the response truncates and curl (Job side) fails loud.
        stream.destroy(new Error(`restic dump exited ${code}: ${stderrBuf.trim()}`));
      }
    });

    // Stream closed. On a normal completion the child has already exited
    // (handled above) — nothing to kill. Only when the consumer abandons
    // the stream BEFORE the child exits (HTTP client disconnect) do we
    // SIGKILL so a half-read dump doesn't pin a semaphore slot.
    stream.on('close', () => {
      if (!childExited) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* raced with exit */
        }
      }
      releaseOnce();
    });

    return await gate;
  } catch (err) {
    if (sftpCleanup) await sftpCleanup();
    releaseOnce();
    throw err;
  }
}

// ─── Snapshot tree listing (restic-native files browse) ─────────────────────

const LS_DIR_RE = /^\/(?:[A-Za-z0-9._@ -]+(?:\/[A-Za-z0-9._@ -]+)*\/?)?$/;

/** One node as restic emits per line in `ls --json`. */
export interface ResticLsNode {
  /** Absolute path inside the snapshot, e.g. `/source/var/www/index.php`. */
  readonly path: string;
  readonly type: 'file' | 'dir';
  readonly size: number;
  /** RFC3339 mtime (best-effort — restic emits an ISO string). */
  readonly mtime: string;
}

export interface RunResticStatsArgs {
  readonly target: BackupTarget;
  readonly passwordHex: string;
  /** Full per-(tenant, component) restic repo URI (buildResticRepoUri). */
  readonly repoUri: string;
  readonly semaphore?: ResticConcurrencySemaphore;
}

export interface ResticStats {
  /** Deduplicated size of the repository's data, in bytes. */
  readonly totalSizeBytes: number;
  readonly totalFileCount: number;
  readonly snapshotCount: number;
}

/**
 * `restic stats --mode raw-data` — the TRUE size a tenant's repository
 * occupies on the backup target.
 *
 * This is not derivable from anything we already store.
 * `tenant_restic_repo_state.last_repo_size_bytes` is the bytes PROCESSED by the
 * most recent snapshot run, which for an incremental backup is a small
 * fraction of the repo (a production tenant with ~6 GB of files reported
 * 176 MiB there). Restic deduplicates across snapshots, so summing bundle
 * sizes overstates it just as badly in the other direction.
 *
 * `raw-data` counts the size of the blobs actually stored, which is the number
 * an operator means by "how much is this tenant costing me". `restore-size`
 * (the default mode) answers a different question — how big the data would be
 * if fully restored — and double-counts across snapshots.
 *
 * Read-only and `--no-lock`, so it never blocks or is blocked by a backup.
 * It DOES walk the repository index, which is why this is a button and not
 * something computed on every page load.
 */
export async function runResticStats(args: RunResticStatsArgs): Promise<ResticStats> {
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const env = {
      ...buildResticEnv(args.target),
      RESTIC_PASSWORD: args.passwordHex,
    };
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', args.repoUri);
    cliArgs.push(...performanceOpts(args.target));
    cliArgs.push('--no-lock');
    cliArgs.push('stats', '--mode', 'raw-data', '--json');

    const child = spawnRestic(cliArgs, env);
    let stdoutBuf = '';
    let stderrBuf = '';
    child.stdout.on('data', (c: Buffer) => { stdoutBuf += c.toString('utf8'); });
    child.stderr.on('data', (c: Buffer) => { stderrBuf += c.toString('utf8'); });
    const code = await new Promise<number>((resolve) => {
      const finish = (c: number | null) => resolve(c ?? 0);
      child.on('exit', finish);
      child.on('close', finish);
    });
    if (code !== 0) {
      throw new Error(`restic stats exited ${code}: ${stderrBuf.trim()}`);
    }
    return parseResticStats(stdoutBuf);
  } finally {
    if (sftpCleanup) await sftpCleanup();
    release();
  }
}

/**
 * A restic failure that means "there is no repository at this URI" (exit 10),
 * as opposed to a wrong password, an unreachable backend or a corrupt repo.
 *
 * restic 0.17 and later say so in words. Older builds only fail to open the
 * repository's config file — and so does a backend that cannot be reached,
 * with the same opening words. There the backend's own "no such object" has to
 * be in the message too: a target that is down for a minute must never read as
 * a repository that is not there. One caller prunes on this answer, another
 * chooses which repository to restore from.
 */
export function isResticRepoMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/repository does not exist/i.test(msg)) return true;
  return /unable to open config file/i.test(msg)
    && /specified key does not exist|NoSuchKey|no such file or directory|file does not exist/i.test(msg);
}

/**
 * The repository is there, but this password does not open it: it was written
 * under another PLATFORM_ENCRYPTION_KEY. restic >= 0.17 exits 12; older builds
 * exit 1 with the same message.
 */
export function isResticWrongPasswordError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /exited 12:|wrong password or no key found/i.test(msg);
}

/** A restic failure that means "the repo is locked", not "the repo is broken". */
export function isResticLockError(exitCode: number, stderr: string): boolean {
  // restic >= 0.17 exits 11 for "failed to lock repository". Older builds in the
  // image exit 1 with the message, so match both.
  return exitCode === 11
    || /unable to create lock|repository is already locked|repo already locked/i.test(stderr);
}

export interface RunResticUnlockArgs {
  readonly target: BackupTarget;
  readonly repoUri: string;
  readonly passwordHex: string;
  readonly semaphore?: { acquire: () => Promise<() => void> };
}

/**
 * `restic unlock` — remove STALE locks from a repo.
 *
 * Why this exists: restic takes a lock for `backup`, `forget`, `prune`, `init`
 * and (on a writable bucket) `restore`. If the pod running one of those dies —
 * OOM, eviction, node drain, a Job deadline, an operator deleting it — the lock
 * object survives in the repo, and NOTHING in this platform ever removed one.
 * Every later write to that repo then fails with "unable to create lock",
 * permanently, for that tenant or class.
 *
 * Observed twice: staging (mail LIST path, 3-hour stale lock) and
 * DEV, where mail snapshots were dead for 3 days 17 hours with every
 * operator surface still reporting healthy. Both were patched in the mail image
 * alone; this driver serves every tenant/bundle repo, so recovery belongs here
 * too. A `bk-files` Job killed by OutOfcpu — which happened on staging the same
 * day — leaves exactly this state on a tenant's files repo.
 *
 * Plain `unlock`, never `--remove-all`: it removes only locks whose owner is
 * gone, so it cannot trample a run that is genuinely in flight. Callers should
 * retry the operation ONCE after this returns; a lock that survives an unlock is
 * held by a live process, and looping past that is the trampling this avoids.
 */
export async function runResticUnlock(args: RunResticUnlockArgs): Promise<void> {
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  try {
    await execResticUnlock(args);
  } finally {
    release();
  }
}

/**
 * `restic unlock` WITHOUT acquiring a concurrency slot.
 *
 * Recovery runs from inside an operation that already holds one. Re-acquiring
 * there would deadlock: the semaphore caps in-flight restic at 4, so four
 * concurrent forgets that each hit a stale lock would each wait for a slot none
 * of them can release until the unlock they are waiting on completes. Callers
 * that are NOT already inside a slot must use `runResticUnlock`, which takes one.
 */
async function execResticUnlock(args: RunResticUnlockArgs): Promise<void> {
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const env = {
      ...buildResticEnv(args.target),
      RESTIC_PASSWORD: args.passwordHex,
    };
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', args.repoUri);
    cliArgs.push(...performanceOpts(args.target));
    cliArgs.push('unlock');

    const child = spawnRestic(cliArgs, env);
    let stderrBuf = '';
    child.stderr.on('data', (c: Buffer) => { stderrBuf += c.toString('utf8'); });
    child.stdout.on('data', () => { /* drain */ });
    const code = await new Promise<number>((resolve) => {
      const finish = (c: number | null) => resolve(c ?? 0);
      child.on('exit', finish);
      child.on('close', finish);
    });
    if (code !== 0) {
      throw new ResticCommandError('restic unlock', code, stderrBuf);
    }
  } finally {
    if (sftpCleanup) await sftpCleanup();
  }
}

export interface ResticLockRecovery {
  /** Operation name for logs, e.g. 'restic forget'. */
  readonly label: string;
  /** Everything `restic unlock` needs to reach the same repo. */
  readonly unlock: RunResticUnlockArgs;
  readonly log?: { warn: (msg: string) => void };
}

/**
 * Run a restic operation; if it fails because the repo is LOCKED, clear stale
 * locks and try exactly once more.
 *
 * Exactly once, deliberately. Plain `unlock` removes only locks whose owner is
 * gone, so a lock that survives it is held by a process that is still alive —
 * looping past that point is precisely the trampling `--remove-all` would do.
 * The second failure is reported as such rather than retried.
 *
 * Only for operations that are safe to repeat: forget, prune and init are
 * idempotent. Backup is NOT — see `clearLockAndRethrow`.
 */
async function withStaleLockRetry<T>(
  rec: ResticLockRecovery,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof ResticCommandError) || !isResticLockError(err.exitCode, err.stderr)) {
      throw err;
    }
    rec.log?.warn(`${rec.label}: repository is locked — clearing stale locks and retrying once`);
    try {
      await execResticUnlock(rec.unlock);
    } catch (unlockErr) {
      const detail = unlockErr instanceof Error ? unlockErr.message : String(unlockErr);
      throw new Error(`${rec.label}: repository is locked and \`restic unlock\` failed: ${detail} (original: ${err.message})`);
    }
    try {
      return await run();
    } catch (retryErr) {
      if (retryErr instanceof ResticCommandError && isResticLockError(retryErr.exitCode, retryErr.stderr)) {
        throw new ResticCommandError(
          `${rec.label} (lock survived unlock — held by a live process)`,
          retryErr.exitCode,
          retryErr.stderr,
        );
      }
      throw retryErr;
    }
  }
}

/**
 * Clear a stale lock left by a failure that CANNOT be retried in place, then
 * rethrow with `lockCleared` set.
 *
 * `runResticBackup` streams a one-shot `Readable` — an HTTP request body from
 * the tenant Job. Once restic has been handed that stream there is no second
 * attempt to make: a retry would push an empty or truncated payload and record
 * it as a successful backup, which is worse than the failure it papers over. So
 * the driver does the durable half of the repair — the lock goes, so the NEXT
 * scheduled run succeeds without a human — while this attempt still fails loudly.
 */
async function clearLockAndRethrow(
  rec: ResticLockRecovery,
  err: ResticCommandError,
): Promise<never> {
  rec.log?.warn(`${rec.label}: repository is locked — clearing stale locks (this attempt cannot be retried: stdin is a one-shot stream)`);
  let cleared = false;
  try {
    await execResticUnlock(rec.unlock);
    cleared = true;
  } catch (unlockErr) {
    const detail = unlockErr instanceof Error ? unlockErr.message : String(unlockErr);
    rec.log?.warn(`${rec.label}: restic unlock failed: ${detail}`);
  }
  throw new ResticCommandError(rec.label, err.exitCode, err.stderr, cleared);
}

/**
 * Parse `restic stats --json`. Exported for unit-testing without a repo.
 *
 * Restic emits a single JSON object; field names have been stable across 0.16
 * and 0.17. A missing field means a restic version we do not understand — 0 is
 * returned rather than NaN, because NaN serialises to null and would render as
 * an empty cell that looks like "no backups" instead of "unknown".
 */
export function parseResticStats(stdout: string): ResticStats {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('restic stats returned no output');
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`restic stats returned unparseable JSON: ${trimmed.slice(0, 200)}`);
  }
  const o = parsed as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    totalSizeBytes: num(o.total_size),
    totalFileCount: num(o.total_file_count),
    snapshotCount: num(o.snapshots_count),
  };
}

export interface RunResticLsArgs {
  readonly target: BackupTarget;
  readonly passwordHex: string;
  /** Full per-(tenant, component) restic repo URI (buildResticRepoUri). */
  readonly repoUri: string;
  readonly snapshotId: string;
  /**
   * Optional absolute directory inside the snapshot to list. restic
   * `ls <snap> <dir>` lists that subtree; we list it and the caller
   * filters to direct children. Must be an absolute path with no `..`.
   * When omitted, lists the whole snapshot (caller filters to the root's
   * direct children).
   */
  readonly dir?: string;
  /** `--no-lock` — listing is read-only; default true so a stale lock
   *  from a crashed write never blocks a browse. */
  readonly readOnly?: boolean;
  readonly semaphore?: ResticConcurrencySemaphore;
}

/**
 * Run `restic ls <snapshotId> [dir] --json --no-lock` against the
 * per-tenant repo and parse the node stream.
 *
 * `restic ls --json` emits NDJSON: a leading snapshot object
 * (`{"time":…,"tree":…,"id":…,"short_id":…,"struct_type":"snapshot"}`)
 * followed by one node object per entry
 * (`{"name":…,"type":"file"|"dir","path":…,"size":…,"mtime":…,
 *   "struct_type":"node"}`). We skip the leading snapshot object and
 * map every node into `{path, type, size, mtime}`.
 *
 * NOTE on field names: verified against restic 0.18 `ls --json` output —
 * `struct_type`, `name`, `type`, `path`, `size`, `mode`, `mtime`. The
 * snapshot header is distinguished by `struct_type === 'snapshot'` (or,
 * defensively, the ABSENCE of a `path`). Both checks are applied.
 */
export async function runResticLs(args: RunResticLsArgs): Promise<ResticLsNode[]> {
  if (!SNAPSHOT_ID_RE.test(args.snapshotId)) {
    throw new Error(`runResticLs: invalid snapshotId '${args.snapshotId}'`);
  }
  if (args.dir !== undefined) {
    if (!LS_DIR_RE.test(args.dir) || args.dir.split('/').includes('..')) {
      throw new Error(`runResticLs: invalid dir '${args.dir}'`);
    }
  }
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const env = {
      ...buildResticEnv(args.target),
      RESTIC_PASSWORD: args.passwordHex,
    };
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', args.repoUri);
    cliArgs.push(...performanceOpts(args.target));
    if (args.readOnly ?? true) cliArgs.push('--no-lock');
    cliArgs.push('ls', args.snapshotId);
    if (args.dir !== undefined) cliArgs.push(args.dir);
    cliArgs.push('--json');

    const child = spawnRestic(cliArgs, env);
    let stdoutBuf = '';
    let stderrBuf = '';
    child.stdout.on('data', (c: Buffer) => {
      stdoutBuf += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderrBuf += c.toString('utf8');
    });
    const code = await new Promise<number>((resolve) => {
      const finish = (c: number | null) => resolve(c ?? 0);
      child.on('exit', finish);
      child.on('close', finish);
    });
    if (code !== 0) {
      throw new Error(`restic ls exited ${code}: ${stderrBuf.trim()}`);
    }
    return parseResticLs(stdoutBuf);
  } finally {
    if (sftpCleanup) await sftpCleanup();
    release();
  }
}

/**
 * Parse `restic ls --json` NDJSON output into nodes. Skips the leading
 * snapshot object (struct_type 'snapshot' or any line lacking a `path`).
 * Exported for unit-testing without a repo.
 */
// `restic ls <snap> <dir>` recurses the WHOLE subtree under <dir>, so a
// huge directory can emit millions of node lines. Cap the buffered set to
// bound platform-api heap — far above any realistic site (the platform
// targets 50–100 tenants with ordinary web/mail data), so a normal browse
// never trips it; a pathological tree errors cleanly instead of OOMing.
export const MAX_RESTIC_LS_NODES = 2_000_000;

export function parseResticLs(stdout: string): ResticLsNode[] {
  const out: ResticLsNode[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    // Skip the leading snapshot header.
    if (obj.struct_type === 'snapshot') continue;
    const path = obj.path;
    if (typeof path !== 'string' || path.length === 0) continue; // header / malformed
    const type = obj.type === 'dir' ? 'dir' : obj.type === 'file' ? 'file' : null;
    if (!type) continue; // skip symlinks / sockets / unknown node kinds
    if (out.length >= MAX_RESTIC_LS_NODES) {
      throw new Error(`restic ls: directory subtree exceeds ${MAX_RESTIC_LS_NODES} entries — too large to browse`);
    }
    out.push({
      path,
      type,
      size: typeof obj.size === 'number' ? obj.size : Number(obj.size ?? 0) || 0,
      mtime: typeof obj.mtime === 'string' ? obj.mtime : '',
    });
  }
  return out;
}

// ─── Snapshot listing (Phase 1.5) ───────────────────────────────────────────

export interface ResticSnapshotMeta {
  readonly id: string;
  readonly shortId: string;
  readonly time: string;
  readonly tags: ReadonlyArray<string>;
}

export interface ListResticSnapshotsArgs {
  readonly target: BackupTarget;
  readonly passwordHex: string;
  readonly readOnly: boolean;
  /**
   * Explicit per-(tenant,component) repo URI (from `buildResticRepoUri`).
   * When omitted we derive it from the target via
   * `buildResticRepoUriForRestore`, which for a SHIM target only yields the
   * class-root repo (no per-tenant prefix) — so callers listing a specific
   * tenant's component repo (e.g. the bundle verifier) MUST pass this.
   */
  readonly repoUri?: string;
  /** Server-side narrowing: every filter becomes `--tag <k=v>`. */
  readonly tagFilters?: ReadonlyArray<string>;
  readonly semaphore?: ResticConcurrencySemaphore;
  /**
   * Kill restic after this long. For a target that may not answer: restic
   * itself goes on retrying, and holds its semaphore slot meanwhile.
   */
  readonly timeoutMs?: number;
}

export async function listResticSnapshots(args: ListResticSnapshotsArgs): Promise<ResticSnapshotMeta[]> {
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    // For listing we don't need a per-component repo URI — the restic
    // repo IS the per-(tenant,component) directory. Caller passes a
    // BackupTarget already pointed at a specific repo prefix; we
    // mirror it without appending. Use a pseudo-component to satisfy
    // the type constraint on the URI builder; for listing we skip the
    // URI rewrite and use the target's repo path directly. Implementation
    // detail: callers always invoke via resolveExternalRepoUri which
    // yields the exact repo URI — listing is a thin shim around that.
    const repoUri = args.repoUri ?? buildResticRepoUriForRestore(args.target, 'list-only');
    const env = {
      ...buildResticEnv(args.target),
      RESTIC_PASSWORD: args.passwordHex,
    };
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', repoUri);
    cliArgs.push(...performanceOpts(args.target));
    if (args.readOnly) cliArgs.push('--no-lock');
    cliArgs.push('snapshots', '--json');
    // Reviewer #3 HIGH: validate every tag filter before it reaches
    // argv. A filter starting with `--` would not inject a flag (restic
    // parses positionally) but inconsistent shapes are still a smell;
    // we want a tight allowlist so route-bound callers can't pass
    // arbitrary user input through.
    for (const t of args.tagFilters ?? []) {
      if (!TAG_FILTER_RE.test(t)) {
        throw new Error(`listResticSnapshots: invalid tag filter '${t}'`);
      }
      cliArgs.push('--tag', t);
    }
    if (args.timeoutMs !== undefined) {
      return parseSnapshotList(await runBoundedRestic({
        label: 'restic snapshots', cliArgs, env, timeoutMs: args.timeoutMs,
      }));
    }
    const child = spawnRestic(cliArgs, env);
    let stdoutBuf = '';
    let stderrBuf = '';
    child.stdout.on('data', (c: Buffer) => {
      stdoutBuf += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderrBuf += c.toString('utf8');
    });
    const code = await new Promise<number>((resolve) => {
      // Killed by a signal is a failure, not "no snapshots": a caller picks the repository on it.
      const finish = (c: number | null) => resolve(c ?? -1);
      child.on('exit', finish);
      child.on('close', finish);
    });
    if (code !== 0) {
      throw new Error(`restic snapshots exited ${code}: ${stderrBuf.trim()}`);
    }
    const parsed = parseSnapshotList(stdoutBuf);
    return parsed;
  } finally {
    if (sftpCleanup) await sftpCleanup();
    release();
  }
}

function parseSnapshotList(stdoutBuf: string): ResticSnapshotMeta[] {
  const trimmed = stdoutBuf.trim();
  if (!trimmed) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`restic snapshots: malformed JSON (${(err as Error).message})`);
  }
  if (!Array.isArray(arr)) return [];
  return arr.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      id: String(r.id ?? ''),
      shortId: String(r.short_id ?? ''),
      time: String(r.time ?? ''),
      tags: Array.isArray(r.tags) ? (r.tags as unknown[]).map(String) : [],
    };
  });
}

/**
 * For restore + list operations the caller provides a BackupTarget
 * that ALREADY points at the per-tenant repo. We pass it through
 * verbatim to restic. (For backup we own the prefix construction —
 * see buildResticRepoUri.)
 */
function buildResticRepoUriForRestore(target: BackupTarget, _hint: string): string {
  switch (target.kind) {
    case 's3':
      return `s3:${target.s3Endpoint.replace(/\/$/, '')}/${target.s3Bucket}${
        target.s3Prefix ? `/${target.s3Prefix.replace(/^\/+|\/+$/g, '')}` : ''
      }`;
    case 'ssh': {
      const path = target.sshPath.replace(/^\/+|\/+$/g, '');
      return path
        ? `sftp:${target.sshUser}@${target.sshHost}:${path}`
        : `sftp:${target.sshUser}@${target.sshHost}:`;
    }
    case 'hostpath':
      return target.hostPath.replace(/\/$/, '');
    case 'shim': {
      // Restore path: caller has already determined which per-tenant
      // restic repo to read from. The shim's bucket = class name; the
      // per-tenant subpath is in target.bucket (or appended by caller).
      // For symmetry with the s3 branch above, return just the
      // endpoint + bucket; caller may append the per-tenant prefix
      // via separate logic. The bundle restore code paths re-build the
      // URI per-call via buildResticRepoUri anyway.
      const ep = target.endpoint.replace(/\/$/, '');
      return `s3:${ep}/${target.bucket}`;
    }
  }
}

// ─── Key management (Phase 1.5) ─────────────────────────────────────────────

const PASSWORD_HEX_RE = /^[0-9a-fA-F]{64}$/;

export interface AddResticKeyArgs {
  readonly target: BackupTarget;
  /** Existing password that already opens the repo (typically the
   *  source-region primary password). */
  readonly currentPasswordHex: string;
  /** New password to add (DR-recovery or one-shot migration key). */
  readonly newPasswordHex: string;
  /** Free-text label restic stores with the new key. Helps operators
   *  identify which key to remove later. */
  readonly hostLabel?: string;
  readonly userLabel?: string;
  readonly semaphore?: ResticConcurrencySemaphore;
}

/**
 * Run `restic key add`. The new password is fed via stdin so it never
 * appears on argv or in /proc/<pid>/environ. Used by the orchestrator
 * after first-successful-backup to attach the cluster's DR-recovery
 * password, and by the admin UI for one-shot migration keys.
 */
export async function addResticKey(args: AddResticKeyArgs): Promise<void> {
  if (!PASSWORD_HEX_RE.test(args.currentPasswordHex)) {
    throw new Error('addResticKey: currentPasswordHex must be 64 hex chars');
  }
  if (!PASSWORD_HEX_RE.test(args.newPasswordHex)) {
    throw new Error('addResticKey: newPasswordHex must be 64 hex chars');
  }
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const repoUri = buildResticRepoUriForRestore(args.target, 'key-add');
    const env = {
      ...buildResticEnv(args.target),
      RESTIC_PASSWORD: args.currentPasswordHex,
    };
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', repoUri);
    cliArgs.push(...performanceOpts(args.target));
    cliArgs.push('key', 'add');
    cliArgs.push('--new-password-file', '/dev/stdin');
    // Reviewer #5 MEDIUM: validate labels — a value like
    // '--new-password-file' would push '--host' '--new-password-file'
    // into argv, redirecting restic's password file to whatever the
    // userLabel value happens to be (the next argv element).
    if (args.hostLabel) {
      if (!LABEL_RE.test(args.hostLabel)) {
        throw new Error(`addResticKey: invalid hostLabel '${args.hostLabel}'`);
      }
      cliArgs.push('--host', args.hostLabel);
    }
    if (args.userLabel) {
      if (!LABEL_RE.test(args.userLabel)) {
        throw new Error(`addResticKey: invalid userLabel '${args.userLabel}'`);
      }
      cliArgs.push('--user', args.userLabel);
    }

    const child = spawnRestic(cliArgs, env);
    let stderrBuf = '';
    child.stdout.on('data', () => {
      /* drop */
    });
    child.stderr.on('data', (c: Buffer) => {
      stderrBuf += c.toString('utf8');
    });
    child.stdin.write(args.newPasswordHex);
    child.stdin.end();
    const code = await new Promise<number>((resolve) => {
      const finish = (c: number | null) => resolve(c ?? 0);
      child.on('exit', finish);
      child.on('close', finish);
    });
    if (code !== 0) {
      throw new Error(`restic key add exited ${code}: ${stderrBuf.trim()}`);
    }
  } finally {
    if (sftpCleanup) await sftpCleanup();
    release();
  }
}

// ─── Repo initialisation (Phase 1 piece #7) ─────────────────────────────────

/**
 * Serialises `restic init` for one repository.
 *
 * Implemented by `repo-init-lock.ts` (Postgres advisory lock) — the
 * indirection keeps this module free of a database dependency, which
 * the header contract above promises.
 */
export type RepoInitSerialiser = <T>(repoUri: string, run: () => Promise<T>) => Promise<T>;

/**
 * Opt OUT of init serialisation. Only for call sites with no database
 * handle. `serialise` is a REQUIRED argument so that choosing this is
 * visible in the diff rather than an omission nobody notices.
 */
export const NO_REPO_INIT_SERIALISATION: RepoInitSerialiser = (_repoUri, run) => run();

/**
 * How many times to re-attempt init after losing an init race, and how
 * long to wait between attempts. The winner writes `config` within
 * milliseconds of its key file, so one retry almost always suffices;
 * three bounds a genuinely broken repo (keys present, config missing)
 * to ~3s before it is reported.
 */
const INIT_RACE_RETRIES = 3;
const INIT_RACE_DELAY_MS = 1_000;

/**
 * Run `restic init` if the repo doesn't exist yet. Idempotent:
 * restic returns exit 0 with "config file already exists" when the
 * repo is already present, and we treat any "already exists" stderr
 * as success regardless of exit code (defence against future restic
 * exit-code changes).
 *
 * Required because `restic backup --stdin` against an uninitialised
 * repo exits immediately with non-zero. The early exit then closes
 * the subprocess's stdin, which makes our pipe write throw EPIPE on
 * a Socket with no error listener — and Node's default behaviour is
 * to crash the entire process.
 *
 * `serialise` is mandatory: concurrent `restic init` on one repo
 * corrupts it permanently (see repo-init-lock.ts for the incident).
 */
export async function ensureResticRepoInitialised(args: {
  target: BackupTarget;
  passwordHex: string;
  repoUri: string;
  serialise: RepoInitSerialiser;
  log?: { warn: (msg: string) => void };
}): Promise<void> {
  return args.serialise(args.repoUri, () =>
    withStaleLockRetry(
      {
        label: 'restic init',
        unlock: { target: args.target, repoUri: args.repoUri, passwordHex: args.passwordHex },
        log: args.log,
      },
      () => execResticInitAwaitingRace(args),
    ),
  );
}

/**
 * Did this `restic init` fail because ANOTHER initialiser got there first?
 *
 * restic refuses to re-initialise a repo whose `config` it cannot stat
 * but whose `keys/` is non-empty — its own guard against clobbering a
 * repository when the backend fails to report the config file:
 *
 *     Fatal: create key in repository at <repo> failed: repository already contains keys
 *
 * From the loser's side of an init race that is exactly what it sees:
 * the winner has written its key but not yet its `config`. Distinct from
 * "already initialized"/"config file already exists", which `execResticInit`
 * treats as plain success — there the config IS visible and there is
 * nothing to wait for.
 */
export function isResticInitLostRace(err: unknown): boolean {
  return err instanceof ResticCommandError && /already contains keys/i.test(err.stderr);
}

/**
 * Run an init, re-attempting while another initialiser is mid-flight.
 *
 * Retrying IS the check: once the winner's `config` lands, `restic init`
 * reports "already initialized" and returns success. A repo that still
 * has keys and no config after every attempt is genuinely broken, and
 * that is reported rather than swallowed.
 *
 * `sleep` is injectable so tests do not spend the real delay.
 */
export async function retryWhileInitRaceLost<T>(
  run: () => Promise<T>,
  opts: {
    attempts?: number;
    delayMs?: number;
    log?: { warn: (msg: string) => void };
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const attempts = opts.attempts ?? INIT_RACE_RETRIES;
  const delayMs = opts.delayMs ?? INIT_RACE_DELAY_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (err) {
      if (!isResticInitLostRace(err) || attempt >= attempts) throw err;
      opts.log?.warn(
        `restic init: another initialiser holds this repository — re-checking in ${delayMs}ms (attempt ${attempt + 1}/${attempts})`,
      );
      await sleep(delayMs);
    }
  }
}

async function execResticInitAwaitingRace(args: {
  target: BackupTarget;
  passwordHex: string;
  repoUri: string;
  log?: { warn: (msg: string) => void };
}): Promise<void> {
  return retryWhileInitRaceLost(() => execResticInit(args), { log: args.log });
}

async function execResticInit(args: {
  target: BackupTarget;
  passwordHex: string;
  repoUri: string;
}): Promise<void> {
  const env = {
    ...buildResticEnv(args.target),
    RESTIC_PASSWORD: args.passwordHex,
  };
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', args.repoUri);
    cliArgs.push(...performanceOpts(args.target));
    cliArgs.push('init');

    const child = spawnRestic(cliArgs, env);
    let stdoutBuf = '';
    let stderrBuf = '';
    child.stdout.on('data', (c: Buffer) => {
      stdoutBuf += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderrBuf += c.toString('utf8');
    });
    // Unused stdin — close it immediately so restic doesn't wait.
    try {
      child.stdin.on('error', () => undefined);
      child.stdin.end();
    } catch {
      /* ignore */
    }
    const code = await new Promise<number>((resolve) => {
      const finish = (c: number | null) => resolve(c ?? 0);
      child.on('exit', finish);
      child.on('close', finish);
    });
    if (code === 0) return;
    // Idempotent paths: "config file already exists" / "repository already initialized"
    const combined = (stderrBuf + stdoutBuf).toLowerCase();
    if (combined.includes('already') && (combined.includes('exists') || combined.includes('initialized'))) {
      return;
    }
    throw new ResticCommandError('restic init', code, stderrBuf.trim() || stdoutBuf.trim());
  } finally {
    if (sftpCleanup) await sftpCleanup();
  }
}

// ─── Random-suffix helper (used by initRepoIfMissing follow-ups) ────────────

export function randomSuffix(byteLen = 4): string {
  return randomBytes(byteLen).toString('hex');
}

// ─── Retention: forget + prune (ADR-048) ────────────────────────────────────

// `forget` is metadata-only (rewrites the snapshot list); minutes at worst.
const DEFAULT_FORGET_TIMEOUT_MS = 10 * 60 * 1000;
// `prune` repacks blobs and walks the whole index — on a multi-GiB repo over
// a slow link this legitimately runs for tens of minutes.
const DEFAULT_PRUNE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/**
 * Run a short restic command that produces bounded stdout, with a hard
 * timeout. Shared by forget/prune so both get identical stall handling:
 * without the timeout a black-holed S3 endpoint or a stale repo lock would
 * hold the per-pod semaphore slot forever (cap is 2 — two stalls halt every
 * restic operation in the pod until restart).
 */
async function runBoundedRestic(args: {
  readonly label: string;
  readonly cliArgs: ReadonlyArray<string>;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
}): Promise<string> {
  const child = spawnRestic(args.cliArgs, args.env);
  let stdoutBuf = '';
  let stderrBuf = '';
  child.stdout.on('data', (c: Buffer) => { stdoutBuf += c.toString('utf8'); });
  child.stderr.on('data', (c: Buffer) => { stderrBuf += c.toString('utf8'); });
  const exitPromise = new Promise<number>((resolve) => {
    // No exit code = killed by a signal (out of memory, a timeout): not a success.
    const finish = (c: number | null) => resolve(c ?? -1);
    child.on('exit', finish);
    child.on('close', finish);
  });
  let timeoutTimer: NodeJS.Timeout | undefined;
  const timeoutP = new Promise<{ kind: 'timeout' }>((res) => {
    timeoutTimer = setTimeout(() => res({ kind: 'timeout' }), args.timeoutMs);
  });
  try {
    const winner = await Promise.race([
      exitPromise.then((code) => ({ kind: 'done' as const, code })),
      timeoutP,
    ]);
    if (winner.kind === 'timeout') {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 5_000))]);
      throw new Error(`${args.label} timed out after ${Math.round(args.timeoutMs / 1000)}s`);
    }
    if (winner.code !== 0) {
      throw new ResticCommandError(args.label, winner.code, stderrBuf.trim() || stdoutBuf.trim());
    }
    return stdoutBuf;
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

export interface RunResticForgetArgs {
  readonly target: BackupTarget;
  readonly passwordHex: string;
  /** Full per-(tenant, component) repo URI (buildResticRepoUri). */
  readonly repoUri: string;
  /** Snapshot ids to drop. Every id is validated before it reaches argv. */
  readonly snapshotIds: ReadonlyArray<string>;
  readonly semaphore?: ResticConcurrencySemaphore;
  readonly timeoutMs?: number;
  /**
   * Optional logger for stale-lock recovery. Passed as an OBJECT, never a
   * detached `log.warn` — pino's methods need their receiver.
   */
  readonly log?: { warn: (msg: string) => void };
}

/**
 * `restic forget <id...>` — drop snapshot references. Reclaims NO disk space
 * on its own; `runResticPrune` does that. Deliberately split so the retention
 * reconciler can forget across many repos cheaply and prune on a slower,
 * rate-limited cadence.
 *
 * NOT run with `--no-lock`: forget mutates the repo and must take the lock.
 */
export async function runResticForget(args: RunResticForgetArgs): Promise<void> {
  for (const id of args.snapshotIds) {
    if (!SNAPSHOT_ID_RE.test(id)) {
      throw new Error(`runResticForget: invalid snapshot id '${id}'`);
    }
  }
  if (args.snapshotIds.length === 0) return;
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const env = { ...buildResticEnv(args.target), RESTIC_PASSWORD: args.passwordHex };
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', args.repoUri);
    cliArgs.push(...performanceOpts(args.target));
    cliArgs.push('forget', ...args.snapshotIds);
    await withStaleLockRetry(
      {
        label: 'restic forget',
        unlock: { target: args.target, repoUri: args.repoUri, passwordHex: args.passwordHex },
        log: args.log,
      },
      () => runBoundedRestic({
        label: 'restic forget',
        cliArgs,
        env,
        timeoutMs: args.timeoutMs ?? DEFAULT_FORGET_TIMEOUT_MS,
      }),
    );
  } finally {
    if (sftpCleanup) await sftpCleanup();
    release();
  }
}

export interface RunResticPruneArgs {
  readonly target: BackupTarget;
  readonly passwordHex: string;
  readonly repoUri: string;
  /**
   * Bound the repack work in one pass (restic `--max-repack-size`). A repo
   * that needs more than this converges over several nightly runs instead of
   * one multi-hour stall. Accepts restic size syntax, e.g. '2G'.
   */
  readonly maxRepackSize?: string;
  /**
   * Wait this long for a LIVE lock instead of failing at once (restic
   * `--retry-lock`, e.g. '5m'). For a repo another writer touches on a short
   * cadence — the mail snapshot Job runs every few minutes — where colliding
   * with it is routine, not an error worth a notification.
   */
  readonly retryLock?: string;
  readonly semaphore?: ResticConcurrencySemaphore;
  readonly timeoutMs?: number;
  /**
   * Optional logger for stale-lock recovery. Passed as an OBJECT, never a
   * detached `log.warn` — pino's methods need their receiver.
   */
  readonly log?: { warn: (msg: string) => void };
}

const MAX_REPACK_SIZE_RE = /^[0-9]{1,6}[KMGT]$/;
const RETRY_LOCK_RE = /^[0-9]{1,4}[smh]$/;

export interface RunResticForgetByPolicyArgs {
  readonly target: BackupTarget;
  readonly passwordHex: string;
  readonly repoUri: string;
  /** Remove snapshots older than this many days (`--keep-within <n>d`). Null = no age limit. */
  readonly keepWithinDays: number | null;
  /** Keep at most the newest N (`--keep-last <n>`). Null = no count limit. */
  readonly keepLast: number | null;
  /** Restrict the forget to snapshots carrying this tag. */
  readonly tag: string;
  /** restic `--retry-lock`, e.g. '5m' — the repo's own Job may hold the lock. */
  readonly retryLock?: string;
  readonly semaphore?: ResticConcurrencySemaphore;
  readonly timeoutMs?: number;
  readonly log?: { warn: (msg: string) => void };
}

const FORGET_TAG_RE = /^[A-Za-z0-9._=-]{1,128}$/;

/**
 * Apply a days / keep-last policy with `restic forget` — ONE PASS PER LIMIT,
 * so a snapshot is removed when EITHER limit removes it (whichever comes
 * first). A single `forget --keep-within D --keep-last N` keeps a snapshot
 * when either rule wants it: the opposite. The mail snapshot Job runs the same
 * passes with the same flags (snapshot-upload.sh); keep them in step.
 *
 * `--keep-within` counts back from the NEWEST snapshot, so a repo whose
 * snapshots stopped keeps its last restore point. Reclaims no space — prune.
 */
export async function runResticForgetByPolicy(args: RunResticForgetByPolicyArgs): Promise<void> {
  const passes: string[][] = [];
  if (args.keepWithinDays !== null) {
    if (!Number.isInteger(args.keepWithinDays) || args.keepWithinDays < 1) {
      throw new Error(`runResticForgetByPolicy: invalid keepWithinDays '${args.keepWithinDays}'`);
    }
    passes.push(['--keep-within', `${args.keepWithinDays}d`]);
  }
  if (args.keepLast !== null) {
    if (!Number.isInteger(args.keepLast) || args.keepLast < 1) {
      throw new Error(`runResticForgetByPolicy: invalid keepLast '${args.keepLast}'`);
    }
    passes.push(['--keep-last', String(args.keepLast)]);
  }
  // No limit at all would forget nothing, and restic refuses a policy-less
  // forget anyway; saying so beats a confusing restic error.
  if (passes.length === 0) throw new Error('runResticForgetByPolicy: no limit given');
  if (!FORGET_TAG_RE.test(args.tag)) throw new Error(`runResticForgetByPolicy: invalid tag '${args.tag}'`);
  if (args.retryLock !== undefined && !RETRY_LOCK_RE.test(args.retryLock)) {
    throw new Error(`runResticForgetByPolicy: invalid retryLock '${args.retryLock}'`);
  }
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const env = { ...buildResticEnv(args.target), RESTIC_PASSWORD: args.passwordHex };
    const base: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      base.push(...prepared.args);
    }
    base.push('--repo', args.repoUri, ...performanceOpts(args.target));
    for (const pass of passes) {
      const cliArgs = [...base, 'forget', ...pass, '--tag', args.tag];
      if (args.retryLock) cliArgs.push('--retry-lock', args.retryLock);
      await withStaleLockRetry(
        {
          label: 'restic forget',
          unlock: { target: args.target, repoUri: args.repoUri, passwordHex: args.passwordHex },
          log: args.log,
        },
        () => runBoundedRestic({
          label: 'restic forget',
          cliArgs,
          env,
          timeoutMs: args.timeoutMs ?? DEFAULT_FORGET_TIMEOUT_MS,
        }),
      );
    }
  } finally {
    if (sftpCleanup) await sftpCleanup();
    release();
  }
}

/**
 * `restic prune` — the step that actually frees space. Expensive: walks the
 * index and repacks partially-used pack files.
 */
export async function runResticPrune(args: RunResticPruneArgs): Promise<void> {
  if (args.maxRepackSize !== undefined && !MAX_REPACK_SIZE_RE.test(args.maxRepackSize)) {
    throw new Error(`runResticPrune: invalid maxRepackSize '${args.maxRepackSize}'`);
  }
  if (args.retryLock !== undefined && !RETRY_LOCK_RE.test(args.retryLock)) {
    throw new Error(`runResticPrune: invalid retryLock '${args.retryLock}'`);
  }
  const sem = args.semaphore ?? DEFAULT_SEM;
  const release = await sem.acquire();
  let sftpCleanup: (() => Promise<void>) | null = null;
  try {
    const env = { ...buildResticEnv(args.target), RESTIC_PASSWORD: args.passwordHex };
    const cliArgs: string[] = [];
    if (args.target.kind === 'ssh') {
      const prepared = await prepareSftpArgs(args.target);
      sftpCleanup = prepared.cleanup;
      cliArgs.push(...prepared.args);
    }
    cliArgs.push('--repo', args.repoUri);
    cliArgs.push(...performanceOpts(args.target));
    if (args.retryLock) cliArgs.push('--retry-lock', args.retryLock);
    cliArgs.push('prune');
    if (args.maxRepackSize) cliArgs.push('--max-repack-size', args.maxRepackSize);
    await withStaleLockRetry(
      {
        label: 'restic prune',
        unlock: { target: args.target, repoUri: args.repoUri, passwordHex: args.passwordHex },
        log: args.log,
      },
      () => runBoundedRestic({
        label: 'restic prune',
        cliArgs,
        env,
        timeoutMs: args.timeoutMs ?? DEFAULT_PRUNE_TIMEOUT_MS,
      }),
    );
  } finally {
    if (sftpCleanup) await sftpCleanup();
    release();
  }
}
