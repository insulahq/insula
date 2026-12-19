/**
 * The standby copier's failed passes, against a real Postgres: the unit tests
 * stub Drizzle and cannot see whether the jsonb SQL keeps each node's run, or
 * whether the next successful report clears it.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import crypto from 'node:crypto';
import { getTestDb, runMigrations, isDbAvailable } from '../../test-helpers/db.js';
import { systemSettings } from '../../db/schema.js';
import { getStandbyFailures, getStandbyReports, recordStandbyFailure, recordStandbyReport } from './standby-reports.js';

const skipIntegration = !await isDbAvailable();

describe.skipIf(skipIntegration)('standby copier failures (integration)', () => {
  let db: ReturnType<typeof getTestDb>;
  // Node names of this run only: the settings row is shared with other suites.
  const run = crypto.randomUUID().slice(0, 8);
  const n = (s: string) => `sb-${run}-${s}.example.test`;

  beforeAll(async () => {
    await runMigrations();
    db = getTestDb();
    await db.insert(systemSettings).values({ id: 'system' }).onConflictDoNothing();
  });

  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

  it('keeps the latest failed pass of a node, with the copier\'s run', async () => {
    const since = ago(55);
    await recordStandbyFailure(db, { node: n('a'), reason: 'rsync exit 23: first', passes: 1, since });
    await recordStandbyFailure(db, { node: n('a'), reason: 'rsync exit 23: send_files failed to open "k" (in mail-stack): Permission denied (13)', passes: 2, since });
    const f = (await getStandbyFailures(db)).get(n('a'));
    expect(f).toMatchObject({ passes: 2, since, reason: 'rsync exit 23: send_files failed to open "k" (in mail-stack): Permission denied (13)' });
    expect(Date.now() - Date.parse(f!.at)).toBeLessThan(60_000);
  });

  it('holds a start from a node clock ahead of this one at now', async () => {
    await recordStandbyFailure(db, { node: n('f'), reason: 'exit 5', passes: 1, since: new Date(Date.now() + 3_600_000).toISOString() });
    const f = (await getStandbyFailures(db)).get(n('f'));
    expect(f?.since).toBe(f?.at);
  });

  it('a successful report ends that node\'s run and only that node\'s', async () => {
    await recordStandbyFailure(db, { node: n('b'), reason: 'exit 5', passes: 3, since: ago(15) });
    await recordStandbyFailure(db, { node: n('c'), reason: 'exit 5', passes: 1, since: ago(5) });
    await recordStandbyReport(db, { node: n('b'), sizeBytes: 10, fileCount: 2, durationSeconds: 1 });
    const failures = await getStandbyFailures(db);
    expect(failures.has(n('b'))).toBe(false);
    expect(failures.get(n('c'))).toMatchObject({ passes: 1 });
    expect((await getStandbyReports(db)).find((r) => r.node === n('b'))).toMatchObject({ sizeBytes: 10 });
  });

  it('posts of several nodes at the same moment all land', async () => {
    const nodes = Array.from({ length: 8 }, (_, i) => n(`d${i}`));
    await Promise.all(nodes.map((node) => recordStandbyFailure(db, { node, reason: 'exit 5', passes: 1, since: ago(1) })));
    const failures = await getStandbyFailures(db);
    expect(nodes.filter((node) => failures.has(node))).toEqual(nodes);
  });

  it('a report on a fresh install (no failures yet) leaves the column valid', async () => {
    await db.update(systemSettings).set({ mailStandbyFailures: null });
    await recordStandbyReport(db, { node: n('e'), sizeBytes: 1, fileCount: 1, durationSeconds: 0 });
    expect((await getStandbyFailures(db)).size).toBe(0);
  });
});
