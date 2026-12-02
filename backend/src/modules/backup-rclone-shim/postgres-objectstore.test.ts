/**
 * Unit tests for backup-rclone-shim postgres-objectstore.ts (R-X6).
 *
 * Covers:
 *   - Constants match RFC §12 + the database.yaml plugin block
 *   - buildObjectStoreSpec emits the documented shape (endpointURL,
 *     Secret refs, retention)
 *   - buildScheduledBackupSpec includes pluginConfiguration +
 *     suspend toggle
 *   - reconcilePostgresObjectStore happy path: applies 3 resources
 *     in dependency order (Secret → ObjectStore → ScheduledBackup)
 *   - reconcilePostgresObjectStore key-missing path: short-circuits
 *     without calling the apiserver
 *   - reconcilePostgresObjectStore suspend path: when SYSTEM target
 *     unassigned, ScheduledBackup is created with suspend=true
 *
 * The DB is fakeDb-style (returning canned rows); the k8s SDK is
 * vi.fn() mocked. We exercise the orchestration logic, not the
 * apiserver round-trip.
 */

import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';

// ─── Mock the BACKUP_TARGET_KEY loader ───────────────────────────
// The reconciler imports loadBackupTargetKey from ./service.js.
// We mock the WHOLE service module so the test doesn't try to read
// a real k8s Secret.

vi.mock('./service.js', async () => {
  const actual = await vi.importActual<typeof import('./service.js')>('./service.js');
  return {
    ...actual,
    loadBackupTargetKey: vi.fn(async () => ({
      rawKey: Buffer.alloc(32, 1),
      fingerprint: '11'.repeat(8),
      generatedAt: '2026-05-20T00:00:00Z',
    })),
  };
});

import {
  DEFAULT_BACKUP_SCHEDULE,
  DEFAULT_RETENTION_POLICY,
  POSTGRES_NAMESPACE,
  POSTGRES_CLUSTER_NAME,
  POSTGRES_OBJECT_STORE_NAME,
  POSTGRES_SCHEDULED_BACKUP_NAME,
  SHIM_S3_CREDS_SECRET_NAME,
  SHIM_S3_ENDPOINT_URL,
  BARMAN_PLUGIN_NAME,
  BASE_BACKUP_DATA_CONFIGURATION,
  reconcilePostgresObjectStore,
} from './postgres-objectstore.js';
import { ShimKeyMissingError } from './service.js';
import * as service from './service.js';
import type { Database } from '../../db/index.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

describe('postgres-objectstore constants', () => {
  it('binds resources to the platform namespace (where system-db lives)', () => {
    expect(POSTGRES_NAMESPACE).toBe('platform');
    expect(POSTGRES_CLUSTER_NAME).toBe('system-db');
  });

  it('uses the documented CR names per RFC §12', () => {
    expect(POSTGRES_OBJECT_STORE_NAME).toBe('system-postgres-objectstore');
    expect(POSTGRES_SCHEDULED_BACKUP_NAME).toBe('system-db-scheduled-backup');
    expect(SHIM_S3_CREDS_SECRET_NAME).toBe('backup-rclone-shim-creds');
  });

  it('points the shim endpoint at the platform-ns ClusterIP on port 9000', () => {
    expect(SHIM_S3_ENDPOINT_URL).toBe(
      'http://backup-rclone-shim.platform.svc.cluster.local:9000',
    );
  });

  it('plugin name matches what the vendored manifest registers', () => {
    expect(BARMAN_PLUGIN_NAME).toBe('barman-cloud.cloudnative-pg.io');
  });

  it('default schedule is 03:00 UTC + 30-day retention', () => {
    expect(DEFAULT_BACKUP_SCHEDULE).toBe('0 0 3 * * *');
    expect(DEFAULT_RETENTION_POLICY).toBe('30d');
  });
});

// ---------------------------------------------------------------------------
// Test fakes
// ---------------------------------------------------------------------------

interface FakeRow {
  targetId: string;
  storageType: string;
  enabled: number;
}

// Phase 6: the reconciler now also queries
// systemWalArchiveState (in walArchiveOwnsCluster). The fake DB needs
// to return DIFFERENT rows for that table than for the loadSystemTarget
// query — otherwise the existing tests' target-binding row gets
// interpreted as a wal-archive-state row and trips the dual-reconciler
// guard. Distinguish via the table identity passed to `.from()`.
import {
  backupTargetAssignments,
  systemWalArchiveState,
  platformSettings,
} from '../../db/schema.js';

interface WalArchiveStateRow {
  ns: string;
}

function fakeDb(
  rows: FakeRow[],
  walArchiveRows: WalArchiveStateRow[] = [],
  breakerRows: Array<{ value: string }> = [],
): Database {
  // Each select() call produces its own chain instance so the
  // .from(table) argument can swap which dataset the chain resolves
  // to. Without per-call chains, the second select would receive the
  // same rows as the first.
  const newChain = (): Record<string, unknown> => {
    const chain: Record<string, unknown> = {};
    // The dataset this chain resolves to. Defaults to the legacy
    // target rows (back-compat with existing tests).
    let dataset: unknown[] = rows;
    chain.from = vi.fn((table: unknown) => {
      if (table === systemWalArchiveState) dataset = walArchiveRows;
      else if (table === backupTargetAssignments) dataset = rows;
      // WAL-archive circuit-breaker read: default = UNTRIPPED (empty).
      else if (table === platformSettings) dataset = breakerRows;
      return chain;
    });
    for (const m of ['where', 'innerJoin', 'leftJoin', 'orderBy', 'limit']) {
      chain[m] = vi.fn(() => chain);
    }
    chain.then = (resolve: (rows: unknown[]) => unknown) =>
      Promise.resolve(dataset).then(resolve);
    return chain;
  };
  return {
    select: vi.fn(() => newChain()),
    // getClusterId() generate-once path: an empty platformSettings read → insert.
    // The fakeDb's platformSettings reads return `breakerRows` (empty by default),
    // so getClusterId falls through to a generated UUID — the destinationPath
    // assertion matches it by regex.
    insert: vi.fn(() => ({
      values: vi.fn(() => ({ onConflictDoNothing: vi.fn(() => Promise.resolve()) })),
    })),
  } as unknown as Database;
}

function fakeClients() {
  return {
    core: {
      readNamespacedSecret: vi.fn().mockRejectedValue({ statusCode: 404 }),
      createNamespacedSecret: vi.fn().mockResolvedValue({}),
      patchNamespacedSecret: vi.fn().mockResolvedValue({}),
    },
    custom: {
      // Default: ObjectStore + ScheduledBackup not present (404 → create).
      // The reconciler ALSO calls getNamespacedCustomObject for the
      // Cluster CR in ensureClusterBarmanPlugin. A FRESH cluster ships
      // with NO barman plugin (database.yaml no longer declares it) — the
      // reconciler adds it only once a SYSTEM target is bound. Caller can
      // override this default via mockResolvedValueOnce ordering.
      getNamespacedCustomObject: vi.fn().mockImplementation(async (args: { plural?: string }) => {
        if (args.plural === 'clusters') {
          return { spec: { plugins: [] } };
        }
        const err: { statusCode: number } = { statusCode: 404 };
        throw err;
      }),
      createNamespacedCustomObject: vi.fn().mockResolvedValue({}),
      patchNamespacedCustomObject: vi.fn().mockResolvedValue({}),
    },
  };
}

function silentLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

// ---------------------------------------------------------------------------
// reconcilePostgresObjectStore — happy path
// ---------------------------------------------------------------------------

describe('reconcilePostgresObjectStore — happy path', () => {
  it('creates Secret + ObjectStore + ScheduledBackup when SYSTEM is bound', async () => {
    const db = fakeDb([
      { targetId: 't-1', storageType: 's3', enabled: 1 },
    ]);
    const clients = fakeClients();
    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());

    expect(r.state).toBe('STATE_OK');
    expect(r.credentialsSecretApplied).toBe(true);
    expect(r.objectStoreApplied).toBe(true);
    expect(r.scheduledBackupApplied).toBe(true);
    expect(r.scheduledBackupSuspended).toBe(false);
    expect(r.walArchiverEnabled).toBe(true);
    expect(clients.core.createNamespacedSecret).toHaveBeenCalledTimes(1);
    expect(clients.custom.createNamespacedCustomObject).toHaveBeenCalledTimes(2);
  });

  it('adds the barman-cloud plugin entry (isWALArchiver:true) when SYSTEM is bound', async () => {
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }]);
    const clients = fakeClients();
    await reconcilePostgresObjectStore(db, clients as never, silentLog());

    const clusterPatchCall = clients.custom.patchNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'clusters',
    );
    expect(clusterPatchCall).toBeDefined();
    // Merge-patch of the whole plugins array (NOT a JSON-patch op list) —
    // adding the entry is what turns CNPG archive_mode on.
    const body = (clusterPatchCall![0] as {
      body: { spec: { plugins: Array<{ name: string; isWALArchiver?: boolean; parameters?: Record<string, string> }> } };
    }).body;
    expect(Array.isArray(body)).toBe(false);
    const barman = body.spec.plugins.find((p) => p.name === 'barman-cloud.cloudnative-pg.io');
    expect(barman).toMatchObject({
      isWALArchiver: true,
      parameters: { barmanObjectName: 'system-postgres-objectstore' },
    });
  });

  // Phase 6 dual-reconciler ownership guard.
  // Phase 8 extended: defer ObjectStore + ScheduledBackup
  // too — wal-archive owns ALL three CRs (ObjectStore + ScheduledBackup
  // + Cluster.spec.plugins). Only the shim creds Secret stays managed
  // by postgres-objectstore (identical content regardless of who writes).
  it('defers ALL CRs to wal-archive when systemWalArchiveState has a row', async () => {
    const db = fakeDb(
      [{ targetId: 't-1', storageType: 's3', enabled: 1 }],
      [{ ns: 'platform' }], // wal-archive-state row exists → defer
    );
    const clients = fakeClients();
    await reconcilePostgresObjectStore(db, clients as never, silentLog());

    // No Cluster patch.
    const clusterPatchCall = clients.custom.patchNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'clusters',
    );
    expect(clusterPatchCall).toBeUndefined();

    // No ObjectStore create either (Phase 8: wal-archive owns it).
    const objectStoreCreate = clients.custom.createNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'objectstores',
    );
    expect(objectStoreCreate).toBeUndefined();

    // No ScheduledBackup create either.
    const scheduledBackupCreate = clients.custom.createNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'scheduledbackups',
    );
    expect(scheduledBackupCreate).toBeUndefined();

    // But shim creds Secret IS still materialised (harmless; same content).
    expect(clients.core.createNamespacedSecret).toHaveBeenCalled();
  });

  it('keeps the barman plugin REMOVED when the circuit-breaker is TRIPPED (even with a target bound)', async () => {
    // SYSTEM target IS bound, but the WAL-archive breaker tripped (archiving
    // was auto-disabled). The reconciler must NOT re-add the failing archiver.
    const tripped = [{ value: JSON.stringify({ tripped: true, reason: 'pg_wal at 80%', trippedAt: '2026-06-02T00:00:00Z', clusterName: 'system-db' }) }];
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }], [], tripped);
    const clients = fakeClients();
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'clusters') {
        return { spec: { plugins: [{ name: 'barman-cloud.cloudnative-pg.io', isWALArchiver: true, parameters: { barmanObjectName: 'system-postgres-objectstore' } }] } };
      }
      throw { statusCode: 404 };
    });
    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());
    expect(r.walArchiverEnabled).toBe(false);
    const clusterPatchCall = clients.custom.patchNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'clusters',
    );
    expect(clusterPatchCall).toBeDefined();
    const plugins = (clusterPatchCall![0] as { body: { spec: { plugins: Array<{ name: string }> } } }).body.spec.plugins;
    expect(plugins.find((p) => p.name === 'barman-cloud.cloudnative-pg.io')).toBeUndefined();
  });

  it('ENFORCES plugin removal when the breaker is tripped EVEN IF wal-archive owns the entry', async () => {
    // walArchiveOwns=true (systemWalArchiveState row) would normally make this
    // reconciler skip — but a tripped breaker is a safety OVERRIDE: it must
    // actively remove the plugin so the failing archiver can't stay attached.
    const tripped = [{ value: JSON.stringify({ tripped: true, reason: 'pg_wal at 80%', trippedAt: '2026-06-02T00:00:00Z', clusterName: 'system-db' }) }];
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }], [{ ns: 'platform' }], tripped);
    const clients = fakeClients();
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'clusters') {
        return { spec: { plugins: [{ name: 'barman-cloud.cloudnative-pg.io', isWALArchiver: true, parameters: { barmanObjectName: 'system-postgres-objectstore' } }] } };
      }
      throw { statusCode: 404 };
    });
    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());
    expect(r.walArchiverEnabled).toBe(false);
    const clusterPatchCall = clients.custom.patchNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'clusters',
    );
    expect(clusterPatchCall).toBeDefined();
    const plugins = (clusterPatchCall![0] as { body: { spec: { plugins: Array<{ name: string }> } } }).body.spec.plugins;
    expect(plugins.find((p) => p.name === 'barman-cloud.cloudnative-pg.io')).toBeUndefined();
  });

  it('preserves other plugins when ensuring the barman entry present', async () => {
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }]);
    const clients = fakeClients();
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'clusters') {
        return { spec: { plugins: [{ name: 'some-other-plugin.example.io' }] } };
      }
      throw { statusCode: 404 };
    });
    await reconcilePostgresObjectStore(db, clients as never, silentLog());

    const clusterPatchCall = clients.custom.patchNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'clusters',
    );
    const plugins = (clusterPatchCall![0] as {
      body: { spec: { plugins: Array<{ name: string }> } };
    }).body.spec.plugins;
    expect(plugins.find((p) => p.name === 'some-other-plugin.example.io')).toBeDefined();
    expect(plugins.find((p) => p.name === 'barman-cloud.cloudnative-pg.io')).toBeDefined();
  });

  it('renders the ObjectStore CR with shim endpoint + secret refs', async () => {
    const db = fakeDb([
      { targetId: 't-1', storageType: 's3', enabled: 1 },
    ]);
    const clients = fakeClients();
    await reconcilePostgresObjectStore(db, clients as never, silentLog());

    const objectStoreCall = clients.custom.createNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'objectstores',
    );
    expect(objectStoreCall).toBeDefined();
    const body = (objectStoreCall![0] as { body: Record<string, unknown> }).body;
    expect((body.spec as Record<string, unknown>).configuration).toMatchObject({
      // Namespaced by cluster_id (collision-safety): s3://system/<cluster-id>/postgres
      destinationPath: expect.stringMatching(/^s3:\/\/system\/[0-9a-f-]{36}\/postgres$/),
      endpointURL: SHIM_S3_ENDPOINT_URL,
      s3Credentials: {
        accessKeyId: { name: SHIM_S3_CREDS_SECRET_NAME, key: 'access_key' },
        secretAccessKey: { name: SHIM_S3_CREDS_SECRET_NAME, key: 'secret_key' },
      },
      wal: { compression: 'gzip', maxParallel: 2 },
      data: { compression: 'gzip', immediateCheckpoint: true },
    });
    expect((body.spec as Record<string, unknown>).retentionPolicy).toBe('30d');
  });

  it('renders the ScheduledBackup CR with plugin method + cluster ref', async () => {
    const db = fakeDb([
      { targetId: 't-1', storageType: 's3', enabled: 1 },
    ]);
    const clients = fakeClients();
    await reconcilePostgresObjectStore(db, clients as never, silentLog());

    const sbCall = clients.custom.createNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'scheduledbackups',
    );
    expect(sbCall).toBeDefined();
    const body = (sbCall![0] as { body: Record<string, unknown> }).body;
    expect((body.spec as Record<string, unknown>).method).toBe('plugin');
    expect((body.spec as Record<string, unknown>).pluginConfiguration).toMatchObject({
      name: BARMAN_PLUGIN_NAME,
      parameters: { barmanObjectName: POSTGRES_OBJECT_STORE_NAME },
    });
    expect((body.spec as Record<string, unknown>).cluster).toMatchObject({
      name: POSTGRES_CLUSTER_NAME,
    });
    expect((body.spec as Record<string, unknown>).suspend).toBe(false);
  });

  it('writes Secret data fields access_key + secret_key (base64)', async () => {
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }]);
    const clients = fakeClients();
    await reconcilePostgresObjectStore(db, clients as never, silentLog());

    const secretCall = clients.core.createNamespacedSecret.mock.calls[0];
    expect(secretCall).toBeDefined();
    const body = (secretCall[0] as { body: { data: Record<string, string> } }).body;
    expect(body.data).toHaveProperty('access_key');
    expect(body.data).toHaveProperty('secret_key');
    expect(body.data.access_key).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(body.data.secret_key).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });
});

// ---------------------------------------------------------------------------
// reconcilePostgresObjectStore — suspend path
// ---------------------------------------------------------------------------

describe('reconcilePostgresObjectStore — no SYSTEM target', () => {
  it('still applies Secret + ObjectStore but marks ScheduledBackup suspended', async () => {
    const db = fakeDb([]);
    const clients = fakeClients();
    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());

    expect(r.state).toBe('STATE_NO_SYSTEM_TARGET');
    expect(r.credentialsSecretApplied).toBe(true);
    expect(r.scheduledBackupSuspended).toBe(true);
    expect(r.walArchiverEnabled).toBe(false);

    const sbCall = clients.custom.createNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'scheduledbackups',
    );
    const body = (sbCall![0] as { body: Record<string, unknown> }).body;
    expect((body.spec as Record<string, unknown>).suspend).toBe(true);
  });

  it('REMOVES the barman-cloud plugin entry when SYSTEM unassigned (drops archive_mode)', async () => {
    const db = fakeDb([]);
    const clients = fakeClients();
    // Cluster currently HAS the barman plugin (from a prior bind) + an
    // unrelated plugin. Reconciler must remove ONLY the barman entry so
    // CNPG turns archive_mode off and pg_wal recycles.
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'clusters') {
        return {
          spec: {
            plugins: [
              { name: 'some-other-plugin.example.io' },
              {
                name: 'barman-cloud.cloudnative-pg.io',
                isWALArchiver: true,
                parameters: { barmanObjectName: 'system-postgres-objectstore' },
              },
            ],
          },
        };
      }
      throw { statusCode: 404 };
    });
    await reconcilePostgresObjectStore(db, clients as never, silentLog());

    const clusterPatchCall = clients.custom.patchNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'clusters',
    );
    expect(clusterPatchCall).toBeDefined();
    const plugins = (clusterPatchCall![0] as {
      body: { spec: { plugins: Array<{ name: string }> } };
    }).body.spec.plugins;
    expect(plugins.find((p) => p.name === 'barman-cloud.cloudnative-pg.io')).toBeUndefined();
    // Unrelated plugin survives.
    expect(plugins.find((p) => p.name === 'some-other-plugin.example.io')).toBeDefined();
  });

  it('skips the Cluster patch when SYSTEM unassigned and no barman plugin present (idempotent)', async () => {
    const db = fakeDb([]);
    const clients = fakeClients(); // default cluster mock = fresh, no barman
    await reconcilePostgresObjectStore(db, clients as never, silentLog());

    const clusterPatchCall = clients.custom.patchNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'clusters',
    );
    expect(clusterPatchCall).toBeUndefined();
  });

  it('skips the Cluster patch when SYSTEM bound and barman already present + correct (idempotent)', async () => {
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }]);
    const clients = fakeClients();
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'clusters') {
        return {
          spec: {
            plugins: [
              {
                name: 'barman-cloud.cloudnative-pg.io',
                isWALArchiver: true,
                parameters: { barmanObjectName: 'system-postgres-objectstore' },
              },
            ],
          },
        };
      }
      throw { statusCode: 404 };
    });
    await reconcilePostgresObjectStore(db, clients as never, silentLog());

    const clusterPatchCall = clients.custom.patchNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'clusters',
    );
    expect(clusterPatchCall).toBeUndefined();
  });

  it('skips Cluster patch when Cluster CR is 404 (Flux not yet synced)', async () => {
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }]);
    const clients = fakeClients();
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'clusters') throw { statusCode: 404 };
      throw { statusCode: 404 };
    });
    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());

    // ObjectStore + ScheduledBackup still get created (their plurals
    // returned 404 = "not yet exists, please create"), but the Cluster
    // patch is a no-op. State stays STATE_OK — the next tick converges.
    expect(r.state).toBe('STATE_OK');
    // walArchiverEnabled returns `true` (it's the INTENT — Flux just
    // hasn't applied the Cluster manifest yet; on next tick the patch
    // succeeds).
    expect(r.walArchiverEnabled).toBe(true);
  });

  it('ignores disabled target rows (treats them as unassigned)', async () => {
    const db = fakeDb([
      { targetId: 't-disabled', storageType: 's3', enabled: 0 },
    ]);
    const clients = fakeClients();
    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());
    expect(r.state).toBe('STATE_NO_SYSTEM_TARGET');
    expect(r.scheduledBackupSuspended).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// reconcilePostgresObjectStore — failure paths
// ---------------------------------------------------------------------------

describe('reconcilePostgresObjectStore — failure paths', () => {
  it('STATE_MISSING_KEY when BACKUP_TARGET_KEY is absent', async () => {
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }]);
    const clients = fakeClients();
    // Force the mocked loader to throw ShimKeyMissingError.
    vi.mocked(service.loadBackupTargetKey).mockRejectedValueOnce(
      new ShimKeyMissingError('Secret backup-target-key not found'),
    );
    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());
    expect(r.state).toBe('STATE_MISSING_KEY');
    expect(r.objectStoreApplied).toBe(false);
    expect(r.scheduledBackupApplied).toBe(false);
    expect(clients.core.createNamespacedSecret).not.toHaveBeenCalled();
  });

  it('STATE_ERROR + early return when Secret create fails', async () => {
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }]);
    const clients = fakeClients();
    clients.core.createNamespacedSecret.mockRejectedValueOnce(
      new Error('apiserver overload'),
    );
    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());
    expect(r.state).toBe('STATE_ERROR');
    expect(r.errorMessage).toContain('apiserver overload');
    expect(r.credentialsSecretApplied).toBe(false);
    expect(clients.custom.createNamespacedCustomObject).not.toHaveBeenCalled();
  });

  it('STATE_ERROR + early return when ObjectStore create fails', async () => {
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }]);
    const clients = fakeClients();
    clients.custom.createNamespacedCustomObject.mockImplementationOnce(async () => {
      throw new Error('CRD not registered');
    });
    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());
    expect(r.state).toBe('STATE_ERROR');
    expect(r.errorMessage).toContain('CRD not registered');
    expect(r.credentialsSecretApplied).toBe(true);
    expect(r.objectStoreApplied).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

describe('reconcilePostgresObjectStore — idempotency', () => {
  it('patches when the ObjectStore already exists', async () => {
    const db = fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }]);
    const clients = fakeClients();
    // Pretend the Secret + ObjectStore + ScheduledBackup all exist
    // already (404 → existing flip).
    clients.core.readNamespacedSecret.mockResolvedValueOnce({});
    clients.custom.getNamespacedCustomObject
      .mockResolvedValueOnce({}) // ObjectStore exists
      .mockResolvedValueOnce({}); // ScheduledBackup exists

    const r = await reconcilePostgresObjectStore(db, clients as never, silentLog());
    expect(r.state).toBe('STATE_OK');
    expect(clients.core.createNamespacedSecret).not.toHaveBeenCalled();
    expect(clients.core.patchNamespacedSecret).toHaveBeenCalled();
    expect(clients.custom.createNamespacedCustomObject).not.toHaveBeenCalled();
    // 3 patches: ObjectStore + ScheduledBackup + Cluster (the barman
    // plugin ensure-present merge-patch — absent in the default mock → added).
    expect(clients.custom.patchNamespacedCustomObject).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------
// Base backup settings (spec.configuration.data)
// ---------------------------------------------------------------------------

describe('base backup settings', () => {
  it('ask the standby for an immediate restartpoint', () => {
    expect(BASE_BACKUP_DATA_CONFIGURATION).toEqual({ compression: 'gzip', immediateCheckpoint: true });
  });

  it('the stub ObjectStore in database.yaml carries the same block', () => {
    // A fresh cluster runs on the stub until a SYSTEM target is bound.
    const docs = yaml.loadAll(readFileSync(join(import.meta.dirname, '../../../../k8s/base/database.yaml'), 'utf8')) as Array<
      { kind?: string; spec?: { configuration?: { data?: unknown } } } | null
    >;
    const stub = docs.find((d) => d?.kind === 'ObjectStore');
    expect(stub?.spec?.configuration?.data).toEqual(BASE_BACKUP_DATA_CONFIGURATION);
  });

  // wal-archive writes the ObjectStore only on enable; the periodic pass
  // brings the data block of an ObjectStore enabled before it up to date.
  const OWNED = (): Database => fakeDb([{ targetId: 't-1', storageType: 's3', enabled: 1 }], [{ ns: 'platform' }]);
  const liveObjectStore = (data: Record<string, unknown>) => ({
    spec: {
      configuration: { destinationPath: 's3://system/wal-archive/platform-system-db', data },
      retentionPolicy: '14d',
    },
  });
  const objectStorePatches = (clients: ReturnType<typeof fakeClients>) =>
    clients.custom.patchNamespacedCustomObject.mock.calls.filter(
      (c) => (c[0] as { plural?: string }).plural === 'objectstores',
    );

  it('wal-archive owns: patches ONLY the data block of an ObjectStore that lacks the setting', async () => {
    const clients = fakeClients();
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'objectstores') return liveObjectStore({ compression: 'gzip' });
      if (args.plural === 'clusters') return { spec: { plugins: [] } };
      throw { statusCode: 404 };
    });
    const log = silentLog();
    const r = await reconcilePostgresObjectStore(OWNED(), clients as never, log);

    expect(r.state).toBe('STATE_OK');
    const patches = objectStorePatches(clients);
    expect(patches).toHaveLength(1);
    const [args, opts] = patches[0]! as [{ name: string; namespace: string; body: unknown }, unknown];
    expect(args.name).toBe(POSTGRES_OBJECT_STORE_NAME);
    expect(args.namespace).toBe(POSTGRES_NAMESPACE);
    // The operator's destination and retention are not in the body, so a
    // merge-patch leaves them as they are.
    expect(args.body).toEqual({ spec: { configuration: { data: { compression: 'gzip', immediateCheckpoint: true } } } });
    expect(opts).toBeDefined();
    expect(clients.custom.createNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'objectstores',
    )).toBeUndefined();
    expect(log.info.mock.calls.some((c) => String(c[1]).includes('backup settings updated'))).toBe(true);
  });

  it('wal-archive owns: an ObjectStore that already has the setting is not patched', async () => {
    const clients = fakeClients();
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'objectstores') return liveObjectStore({ compression: 'gzip', immediateCheckpoint: true, jobs: 2 });
      if (args.plural === 'clusters') return { spec: { plugins: [] } };
      throw { statusCode: 404 };
    });
    await reconcilePostgresObjectStore(OWNED(), clients as never, silentLog());
    expect(objectStorePatches(clients)).toHaveLength(0);
  });

  it('wal-archive owns: an explicit immediateCheckpoint false is corrected', async () => {
    const clients = fakeClients();
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'objectstores') return liveObjectStore({ compression: 'gzip', immediateCheckpoint: false });
      if (args.plural === 'clusters') return { spec: { plugins: [] } };
      throw { statusCode: 404 };
    });
    await reconcilePostgresObjectStore(OWNED(), clients as never, silentLog());
    expect(objectStorePatches(clients)).toHaveLength(1);
  });

  it('wal-archive owns: an absent ObjectStore is neither created nor patched', async () => {
    const clients = fakeClients(); // default: objectstores → 404
    await reconcilePostgresObjectStore(OWNED(), clients as never, silentLog());
    expect(objectStorePatches(clients)).toHaveLength(0);
    expect(clients.custom.createNamespacedCustomObject.mock.calls.find(
      (c) => (c[0] as { plural?: string }).plural === 'objectstores',
    )).toBeUndefined();
  });

  it('wal-archive owns: a failed assert is logged and the pass carries on', async () => {
    const clients = fakeClients();
    clients.custom.getNamespacedCustomObject.mockImplementation(async (args: { plural?: string }) => {
      if (args.plural === 'objectstores') throw { statusCode: 503 };
      if (args.plural === 'clusters') return { spec: { plugins: [] } };
      throw { statusCode: 404 };
    });
    const log = silentLog();
    const r = await reconcilePostgresObjectStore(OWNED(), clients as never, log);
    expect(r.state).toBe('STATE_OK');
    expect(r.credentialsSecretApplied).toBe(true);
    expect(log.warn.mock.calls.some((c) => String(c[1]).includes('backup settings failed'))).toBe(true);
  });
});
