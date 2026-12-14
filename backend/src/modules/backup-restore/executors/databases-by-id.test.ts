/**
 * Unit tests for the `databases-by-id` restore executor.
 *
 * The executor's k8s / DB-pod side effects are injected (mirrors
 * `database-predump.ts`), so these tests drive the PURE resolution +
 * import orchestration without a live cluster. The end-to-end import is
 * covered by the tenant backup/restore integration harness (E2E).
 */

import { describe, it, expect, vi } from 'vitest';
import { ApiError } from '../../../shared/errors.js';
import {
  selectTargetDeployments,
  restoreDatabasesForDeployments,
  sanitizeDumpName,
  isPodNotRunning,
  formatSummary,
  summaryCounts,
  isMeantToRun,
  FRESH_FAILURE_MS,
  type TargetDeployment,
  type RequestedDeploymentRow,
  type DatabasesRestoreDeps,
} from './databases-by-id.js';

const BUNDLE_ID = 'bkp-abc123';
const SUFFIX = `-${BUNDLE_ID}.sql`;
const MONGO_SUFFIX = `-${BUNDLE_ID}.archive.gz`;

function dep(id: string, name: string, runtime = 'mariadb'): TargetDeployment {
  return {
    deploymentId: id,
    deploymentName: name,
    catalogCode: runtime,
    catalogRuntime: runtime,
    configuration: { MARIADB_ROOT_PASSWORD: 'secret' },
  };
}

function requested(
  id: string,
  tenantId: string,
  catalogType: string | null,
  name = `dep-${id}`,
): RequestedDeploymentRow {
  return { tenantId, catalogType, deployment: dep(id, name) };
}

/** Ctx is opaque; a marker object is enough for the injected deps. */
type Ctx = { readonly pod: string };

interface DepsOverrides {
  buildDbContext?: DatabasesRestoreDeps<Ctx>['buildDbContext'];
  listDumpFiles?: DatabasesRestoreDeps<Ctx>['listDumpFiles'];
  listDatabaseNames?: DatabasesRestoreDeps<Ctx>['listDatabaseNames'];
  importSql?: DatabasesRestoreDeps<Ctx>['importSql'];
  importMongoArchive?: DatabasesRestoreDeps<Ctx>['importMongoArchive'];
}

function makeDeps(o: DepsOverrides = {}): DatabasesRestoreDeps<Ctx> {
  return {
    buildDbContext: o.buildDbContext ?? (async () => ({ pod: 'db-0' })),
    listDumpFiles: o.listDumpFiles ?? (async () => []),
    listDatabaseNames: o.listDatabaseNames ?? (async () => []),
    importSql: o.importSql ?? (async () => ({ success: true })),
    importMongoArchive: o.importMongoArchive ?? (async () => ({ success: true })),
  };
}

describe('selectTargetDeployments', () => {
  it('kind:all returns every tenant database deployment', () => {
    const all = [dep('d1', 'maria-a'), dep('d2', 'maria-b')];
    const out = selectTargetDeployments({ kind: 'all' }, 't1', all, new Map());
    expect(out.map((d) => d.deploymentId)).toEqual(['d1', 'd2']);
  });

  it('kind:ids returns the requested tenant database deployments', () => {
    const map = new Map<string, RequestedDeploymentRow>([
      ['d1', requested('d1', 't1', 'database')],
      ['d2', requested('d2', 't1', 'database')],
    ]);
    const out = selectTargetDeployments({ kind: 'ids', deploymentIds: ['d2'] }, 't1', [], map);
    expect(out.map((d) => d.deploymentId)).toEqual(['d2']);
  });

  it('kind:ids rejects a foreign-tenant deployment with 404 (no cross-tenant leak)', () => {
    const map = new Map<string, RequestedDeploymentRow>([
      ['d9', requested('d9', 'other-tenant', 'database')],
    ]);
    try {
      selectTargetDeployments({ kind: 'ids', deploymentIds: ['d9'] }, 't1', [], map);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(404);
      expect((err as ApiError).code).toBe('DEPLOYMENT_NOT_FOUND');
    }
  });

  it('kind:ids rejects a missing deployment with 404', () => {
    try {
      selectTargetDeployments({ kind: 'ids', deploymentIds: ['ghost'] }, 't1', [], new Map());
      throw new Error('expected throw');
    } catch (err) {
      expect((err as ApiError).status).toBe(404);
      expect((err as ApiError).code).toBe('DEPLOYMENT_NOT_FOUND');
    }
  });

  it('kind:ids rejects a non-database deployment with 400', () => {
    const map = new Map<string, RequestedDeploymentRow>([
      ['w1', requested('w1', 't1', 'runtime')],
    ]);
    try {
      selectTargetDeployments({ kind: 'ids', deploymentIds: ['w1'] }, 't1', [], map);
      throw new Error('expected throw');
    } catch (err) {
      expect((err as ApiError).status).toBe(400);
      expect((err as ApiError).code).toBe('VALIDATION_ERROR');
    }
  });

  it('kind:ids treats a custom deployment (null catalog type) as non-database (400)', () => {
    const map = new Map<string, RequestedDeploymentRow>([
      ['c1', requested('c1', 't1', null)],
    ]);
    expect(() => selectTargetDeployments({ kind: 'ids', deploymentIds: ['c1'] }, 't1', [], map))
      .toThrow(/not a database deployment/);
  });
});

describe('sanitizeDumpName', () => {
  it('replaces filename-unsafe chars, preserving the allowlist', () => {
    expect(sanitizeDumpName('app_db')).toBe('app_db');
    expect(sanitizeDumpName('my db!')).toBe('my_db_');
    expect(sanitizeDumpName('a/b:c')).toBe('a_b_c');
  });
});

describe('isPodNotRunning', () => {
  it('matches the POD_NOT_FOUND ApiError code', () => {
    expect(isPodNotRunning(new ApiError('POD_NOT_FOUND', 'No running pod found', 503))).toBe(true);
  });
  it('matches by message as a fallback', () => {
    expect(isPodNotRunning(new Error('No running pod for this deployment'))).toBe(true);
  });
  it('does not match unrelated errors', () => {
    expect(isPodNotRunning(new Error('connection refused'))).toBe(false);
  });
});

describe('restoreDatabasesForDeployments', () => {
  it('imports each captured dump into its target database with the right PVC path', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      listDumpFiles: async () => [`database/mariadb/maria-a/predump-app${SUFFIX}`, `database/mariadb/maria-a/predump-shop${SUFFIX}`, 'unrelated.txt'],
      listDatabaseNames: async () => ['app', 'shop'],
      importSql,
    });

    const summary = await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);

    expect(summary.totalImported).toBe(2);
    expect(summary.totalFailed).toBe(0);
    expect(importSql).toHaveBeenCalledTimes(2);
    // (ctx, database, filePath, deploymentSubPath, deploymentId)
    expect(importSql).toHaveBeenNthCalledWith(
      1, { pod: 'db-0' }, 'app', `database/mariadb/maria-a/predump-app${SUFFIX}`, 'database/mariadb/maria-a', 'd1',
    );
    expect(importSql).toHaveBeenNthCalledWith(
      2, { pod: 'db-0' }, 'shop', `database/mariadb/maria-a/predump-shop${SUFFIX}`, 'database/mariadb/maria-a', 'd1',
    );
    expect(summary.deployments[0]!.status).toBe('imported');
  });

  it('only matches dumps for THIS bundle (ignores other-bundle predumps on the PVC)', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      listDumpFiles: async () => [
        `database/mariadb/maria-a/predump-app${SUFFIX}`,
        'database/mariadb/maria-a/predump-app-bkp-OTHER.sql', // stale predump from a different bundle
      ],
      listDatabaseNames: async () => ['app'],
      importSql,
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);
    expect(importSql).toHaveBeenCalledTimes(1);
    expect(importSql).toHaveBeenCalledWith(
      { pod: 'db-0' }, 'app', `database/mariadb/maria-a/predump-app${SUFFIX}`, 'database/mariadb/maria-a', 'd1',
    );
    expect(summary.totalImported).toBe(1);
  });

  it('SKIPS an ambiguous dump when two live db names sanitise to the same token (never imports into the wrong db)', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      // one captured dump for the sanitised token "my_db"
      listDumpFiles: async () => [`database/mariadb/maria-a/predump-my_db${SUFFIX}`],
      // two live databases BOTH sanitise to "my_db" ("my db" → "my_db")
      listDatabaseNames: async () => ['my_db', 'my db'],
      importSql,
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);
    expect(importSql).not.toHaveBeenCalled();
    expect(summary.totalImported).toBe(0);
    expect(summary.deployments[0]!.skipped.join(' ')).toMatch(/maps to 2 live databases/);
  });

  it('SKIPS (does not fail) a deployment whose DB pod is not running', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      buildDbContext: async () => { throw new ApiError('POD_NOT_FOUND', 'No running pod found', 503); },
      importSql,
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);
    expect(importSql).not.toHaveBeenCalled();
    expect(summary.totalFailed).toBe(0);
    expect(summary.totalImported).toBe(0);
    expect(summary.deployments[0]!.status).toBe('skipped');
    expect(summary.deployments[0]!.skipped[0]).toMatch(/not running/);
  });

  it('SKIPS a deployment with no dump on the PVC for this bundle', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      listDumpFiles: async () => ['database/mariadb/maria-a/predump-app-bkp-OTHER.sql'], // none for BUNDLE_ID
      listDatabaseNames: async () => ['app'],
      importSql,
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);
    expect(importSql).not.toHaveBeenCalled();
    expect(summary.totalFailed).toBe(0);
    expect(summary.deployments[0]!.status).toBe('skipped');
    expect(summary.deployments[0]!.skipped[0]).toMatch(/no database dump found/);
  });

  it('SKIPS a dump whose target database is not currently present (recreate-then-retry)', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      listDumpFiles: async () => [`database/mariadb/maria-a/predump-gone${SUFFIX}`],
      listDatabaseNames: async () => ['app'], // 'gone' not present
      importSql,
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);
    expect(importSql).not.toHaveBeenCalled();
    expect(summary.totalSkipped).toBeGreaterThan(0);
    expect(summary.deployments[0]!.status).toBe('skipped');
    expect(summary.deployments[0]!.skipped[0]).toMatch(/not present/);
  });

  it('FAILS the deployment when an import command errors', async () => {
    const deps = makeDeps({
      listDumpFiles: async () => [`database/mariadb/maria-a/predump-app${SUFFIX}`],
      listDatabaseNames: async () => ['app'],
      importSql: async () => ({ success: false, error: 'syntax error near line 3' }),
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);
    expect(summary.totalFailed).toBe(1);
    expect(summary.deployments[0]!.status).toBe('failed');
    expect(summary.deployments[0]!.failed[0]!.database).toBe('app');
    expect(summary.deployments[0]!.failed[0]!.error).toMatch(/syntax error/);
  });

  it('PROPAGATES a non-pod-not-running buildDbContext error (genuine failure)', async () => {
    const deps = makeDeps({
      buildDbContext: async () => { throw new Error('kube apiserver unreachable'); },
    });
    await expect(restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps))
      .rejects.toThrow(/kube apiserver unreachable/);
  });

  it('maps a sanitised dump name back to the real database name for import', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      // real db name 'my db' → predump wrote sanitised 'my_db'
      listDumpFiles: async () => [`database/mariadb/maria-a/predump-my_db${SUFFIX}`],
      listDatabaseNames: async () => ['my db'],
      importSql,
    });
    await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);
    // Import must target the REAL name, from the SANITISED file.
    expect(importSql).toHaveBeenCalledWith(
      { pod: 'db-0' }, 'my db', `database/mariadb/maria-a/predump-my_db${SUFFIX}`, 'database/mariadb/maria-a', 'd1',
    );
  });

  it('aggregates a mixed run (imported + skipped) and marks it imported', async () => {
    const deps = makeDeps({
      listDumpFiles: async () => [`database/mariadb/maria-a/predump-app${SUFFIX}`, `database/mariadb/maria-a/predump-gone${SUFFIX}`],
      listDatabaseNames: async () => ['app'],
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);
    expect(summary.totalImported).toBe(1);
    expect(summary.totalSkipped).toBe(1);
    expect(summary.deployments[0]!.status).toBe('imported');
  });

  it('returns an empty summary for zero targets', async () => {
    const summary = await restoreDatabasesForDeployments([], BUNDLE_ID, makeDeps());
    expect(summary).toEqual({ deployments: [], totalImported: 0, totalSkipped: 0, totalFailed: 0 });
  });

  it('restores a MongoDB .archive.gz dump via importMongoArchive (not importSql)', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const importMongoArchive = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      listDumpFiles: async () => [`database/mongodb/mongo-a/predump-appdb${MONGO_SUFFIX}`],
      // mongorestore recreates namespaces — the db need NOT be present.
      listDatabaseNames: async () => [],
      importSql,
      importMongoArchive,
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'mongo-a', 'mongodb')], BUNDLE_ID, deps);
    expect(importSql).not.toHaveBeenCalled();
    expect(importMongoArchive).toHaveBeenCalledTimes(1);
    // (ctx, filePath, deploymentSubPath, deploymentId) — no db-name arg for mongo.
    expect(importMongoArchive).toHaveBeenCalledWith(
      { pod: 'db-0' }, `database/mongodb/mongo-a/predump-appdb${MONGO_SUFFIX}`, 'database/mongodb/mongo-a', 'd1',
    );
    expect(summary.totalImported).toBe(1);
    expect(summary.deployments[0]!.status).toBe('imported');
    expect(summary.deployments[0]!.imported).toEqual(['appdb']);
  });

  it('FAILS a mongo dump when mongorestore errors', async () => {
    const deps = makeDeps({
      listDumpFiles: async () => [`database/mongodb/mongo-a/predump-appdb${MONGO_SUFFIX}`],
      listDatabaseNames: async () => [],
      importMongoArchive: async () => ({ success: false, error: 'mongorestore: connection refused' }),
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'mongo-a', 'mongodb')], BUNDLE_ID, deps);
    expect(summary.totalFailed).toBe(1);
    expect(summary.deployments[0]!.status).toBe('failed');
    expect(summary.deployments[0]!.failed[0]!.error).toMatch(/mongorestore/);
  });

  it('restoring a SQL deployment SKIPS a sibling mongo .archive.gz (engine-class match)', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const importMongoArchive = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      // The global dump search returns THIS SQL deployment's .sql AND a sibling
      // mongo deployment's .archive.gz (they share the one tenant PVC).
      listDumpFiles: async () => [
        `database/x/dep-a/predump-sqldb${SUFFIX}`,
        `database/x/dep-a/predump-appdb${MONGO_SUFFIX}`,
      ],
      listDatabaseNames: async () => ['sqldb'],
      importSql,
      importMongoArchive,
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'dep-a', 'mariadb')], BUNDLE_ID, deps);
    expect(importSql).toHaveBeenCalledTimes(1);
    // The mongo dump belongs to the mongo deployment — NOT mongorestore'd here
    // (doing so with a mariadb context throws UNSUPPORTED_ENGINE).
    expect(importMongoArchive).not.toHaveBeenCalled();
    expect(summary.totalImported).toBe(1);
  });

  it('restoring a mongo deployment SKIPS a sibling SQL .sql dump', async () => {
    const importSql = vi.fn(async () => ({ success: true }));
    const importMongoArchive = vi.fn(async () => ({ success: true }));
    const deps = makeDeps({
      listDumpFiles: async () => [
        `database/x/mongo-a/predump-appdb${MONGO_SUFFIX}`,
        `database/x/mongo-a/predump-sqldb${SUFFIX}`,
      ],
      listDatabaseNames: async () => [],
      importSql,
      importMongoArchive,
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'mongo-a', 'mongodb')], BUNDLE_ID, deps);
    expect(importMongoArchive).toHaveBeenCalledTimes(1);
    expect(importSql).not.toHaveBeenCalled();
    expect(summary.totalImported).toBe(1);
  });
});

describe('formatSummary', () => {
  it('a totals line, then one line per instance', async () => {
    const deps = makeDeps({
      listDumpFiles: async () => [`database/mariadb/maria-a/predump-app${SUFFIX}`],
      listDatabaseNames: async () => ['app'],
    });
    const summary = await restoreDatabasesForDeployments([dep('d1', 'maria-a')], BUNDLE_ID, deps);
    expect(formatSummary(summary).split('\n')).toEqual([
      'Databases restore: imported 1, skipped 0, failed 0',
      '• maria-a: imported 1 (app)',
    ]);
  });

  // It was one line cut at 500 characters: with a few instances the failures,
  // which come last, were the part that never reached the reader.
  it('keeps every failure and its reason, however long the list', () => {
    const error = `mysql: ${'x'.repeat(300)} at line 3`;
    const many = Array.from({ length: 6 }, (_, i) => ({
      deploymentId: `d${i}`, deploymentName: `maria-${i}`, status: 'failed' as const,
      imported: ['ok'], skipped: [], failed: [{ database: `shop${i}`, error }],
    }));
    const lines = formatSummary({ deployments: many, totalImported: 6, totalSkipped: 0, totalFailed: 6 }).split('\n');
    expect(lines[0]).toBe('Databases restore: imported 6, skipped 0, failed 6');
    expect(lines).toContain('• maria-5: 1 FAILED, imported 1 (ok)');
    expect(lines).toContain(`    shop5 failed: ${error}`);
    expect(lines).toHaveLength(13);
  });

  it('a skipped instance reads as its own reason; several reasons are listed under it', () => {
    const lines = formatSummary({
      deployments: [
        { deploymentId: 'a', deploymentName: 'maria-a', status: 'skipped', imported: [], failed: [], skipped: ['skipped maria-a: database workload not running'] },
        { deploymentId: 'b', deploymentName: 'maria-b', status: 'skipped', imported: [], failed: [], skipped: ["database 'x' not present in maria-b", "database 'y' not present in maria-b"] },
      ],
      totalImported: 0, totalSkipped: 3, totalFailed: 0,
    }).split('\n');
    expect(lines).toEqual([
      'Databases restore: imported 0, skipped 3, failed 0',
      '• skipped maria-a: database workload not running',
      '• maria-b: nothing imported',
      "    database 'x' not present in maria-b",
      "    database 'y' not present in maria-b",
    ]);
  });
});

describe('isMeantToRun', () => {
  const NOW = Date.parse('2030-01-01T12:00:00Z');
  const row = (status: string, ageMs = 0) => ({ status, updatedAt: new Date(NOW - ageMs) });
  it('an instance on its way up counts, however long ago its status changed', () => {
    for (const status of ['running', 'pending', 'deploying', 'upgrading']) {
      expect(isMeantToRun(row(status, 24 * 3600_000), NOW), status).toBe(true);
    }
  });
  it('a fresh failed counts: a DR redeploy reads failed until the new pod runs', () => {
    expect(isMeantToRun(row('failed', 10_000), NOW)).toBe(true);
    expect(isMeantToRun(row('failed', FRESH_FAILURE_MS - 1), NOW)).toBe(true);
  });
  it('an older failed does not: a restore into a broken instance skips it at once, as it did before', () => {
    expect(isMeantToRun(row('failed', FRESH_FAILURE_MS), NOW)).toBe(false);
    expect(isMeantToRun(row('failed', 3600_000), NOW)).toBe(false);
  });
  it('an instance put down on purpose, or a missing row, does not', () => {
    for (const status of ['stopped', 'deleting', 'deleted']) {
      expect(isMeantToRun(row(status), NOW), status).toBe(false);
    }
    expect(isMeantToRun(undefined, NOW)).toBe(false);
  });
});

describe('summaryCounts', () => {
  it('reads back the counts formatSummary states (the DR recovery reports a skip from them)', () => {
    const text = formatSummary({
      deployments: [
        { deploymentId: 'a', deploymentName: 'app-db', status: 'imported', imported: ['shop'], skipped: [], failed: [] },
        { deploymentId: 'b', deploymentName: 'old-db', status: 'skipped', imported: [], skipped: ['skipped old-db: database workload not running'], failed: [] },
      ],
      totalImported: 1, totalSkipped: 1, totalFailed: 0,
    });
    expect(summaryCounts(text)).toEqual({ imported: 1, skipped: 1, failed: 0 });
  });

  it('null for any other message', () => {
    expect(summaryCounts('databases restore — no database deployments to restore')).toBeNull();
    expect(summaryCounts(null)).toBeNull();
  });
});
