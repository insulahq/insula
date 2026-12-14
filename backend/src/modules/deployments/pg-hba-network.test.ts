import { describe, expect, it } from 'vitest';
import type { DbCommandRunner } from './db-exec.js';
import { DbExecError, type DbManagerContext } from './db-manager.js';
import { IMAGE_NETWORK_RULE, PLATFORM_RULE_MARKER, reloadIfReopened, reopenNetworkAccess } from './pg-hba-network.js';

const hex = (s: string): string => Buffer.from(s).toString('hex');
const ctx: DbManagerContext = { kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'c', engine: 'postgresql', rootPassword: '', rootUsername: 'postgres' };
const DATA = '/var/lib/postgresql/18/docker';

/** psql's SQL is the last argument; anything else is recorded whole. `counts`: "<rules>,<not the leftover>". */
function fake(counts: string, opts: { hbaFile?: string; marker?: boolean } = {}) {
  const calls: string[][] = [];
  const run: DbCommandRunner = async (_c, argv) => {
    calls.push(argv);
    const sql = argv[4] === 'psql' ? argv[argv.length - 1]! : '';
    if (sql.includes('pg_hba_file_rules')) return { stdout: `${counts}\n`, stderr: '' };
    if (sql.includes("current_setting('data_directory')")) return { stdout: `${hex(DATA)},${hex(opts.hbaFile ?? `${DATA}/pg_hba.conf`)}\n`, stderr: '' };
    if (argv[0] === 'grep' && !opts.marker) throw new DbExecError('');
    return { stdout: '', stderr: '' };
  };
  const reloads = () => calls.filter((c) => c[c.length - 1] === 'SELECT pg_catalog.pg_reload_conf()').length;
  const appends = () => calls.filter((c) => c[0] === 'sh' && c[2]?.includes('>>'));
  return { calls, reloads, appends, x: { ctx, run } };
}

describe('reopenNetworkAccess', () => {
  it('a file holding only the old reset step\'s trust-only rules: appends the image\'s default rule and reloads', async () => {
    const f = fake('3,0');
    const changed = await reopenNetworkAccess(f.x);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain(IMAGE_NETWORK_RULE);
    // Values travel as arguments, never spliced into the shell line.
    expect(f.appends()[0]!.slice(4)).toEqual([PLATFORM_RULE_MARKER, 'host all all all scram-sha-256', `${DATA}/pg_hba.conf`]);
    expect(f.reloads()).toBe(1);
  });

  it('any other rule — a tenant\'s own, initdb\'s replication lines, a line in error — leaves the file alone', async () => {
    for (const counts of ['6,3', '4,1', '0,0']) {
      const f = fake(counts);
      expect(await reopenNetworkAccess(f.x)).toEqual([]);
      expect(f.calls).toHaveLength(1);
    }
  });

  it('never edits a rules file outside the server\'s data directory', async () => {
    for (const hbaFile of ['/etc/postgresql/pg_hba.conf', `${DATA}/../../pg_hba.conf`]) {
      const f = fake('3,0', { hbaFile });
      expect(await reopenNetworkAccess(f.x)).toEqual([]);
      expect(f.appends()).toEqual([]);
    }
  });
});

describe('reloadIfReopened', () => {
  it('reloads when the file carries the rule put back here (its reload may have failed)', async () => {
    const f = fake('4,1', { marker: true });
    expect(await reloadIfReopened(f.x)).toBe(true);
    expect(f.calls.find((c) => c[0] === 'grep')).toEqual(['grep', '-qxF', PLATFORM_RULE_MARKER, `${DATA}/pg_hba.conf`]);
    expect(f.reloads()).toBe(1);
  });

  it('a file the platform did not touch is not reloaded; a failure is false, never a throw', async () => {
    const f = fake('4,1');
    expect(await reloadIfReopened(f.x)).toBe(false);
    expect(f.reloads()).toBe(0);
    const broken = { ctx, run: (async () => { throw new DbExecError('exec failed'); }) as DbCommandRunner };
    expect(await reloadIfReopened(broken)).toBe(false);
  });
});
