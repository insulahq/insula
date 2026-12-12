import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPasswordResetInitContainer, findAdminPasswordEnvVar } from './password-reset.js';

describe('buildPasswordResetInitContainer', () => {
  const baseArgs = {
    storagePath: 'database/mariadb/my-db',
    volumeMountName: 'tenant-storage',
    cpuRequest: '100m',
    memoryRequest: '400Mi',
  };

  it('starts the temporary MySQL-family server lean, inside the instance\'s memory limit (engine defaults OOM a 300Mi MySQL 8)', () => {
    const mysql = buildPasswordResetInitContainer({ ...baseArgs, catalogCode: 'mysql', image: 'mysql:8.0', passwordEnvVar: 'MYSQL_ROOT_PASSWORD' })!.command[2]!;
    const maria = buildPasswordResetInitContainer({ ...baseArgs, catalogCode: 'mariadb', image: 'mariadb:11', passwordEnvVar: 'MARIADB_ROOT_PASSWORD' })!.command[2]!;
    for (const script of [mysql, maria]) {
      expect(script).toMatch(/--skip-grant-tables[^\n]*--performance-schema=OFF --innodb-buffer-pool-size=32M --innodb-log-buffer-size=4M --max-connections=10/);
    }
    // MySQL-only: MariaDB refuses an option it does not know.
    expect(mysql).toContain('--temptable-max-ram=16M');
    expect(maria).not.toContain('--temptable-max-ram');
  });

  it('starts every engine\'s temporary server no bigger than the server itself', () => {
    const maria = buildPasswordResetInitContainer({ ...baseArgs, catalogCode: 'mariadb', image: 'mariadb:11', passwordEnvVar: 'MARIADB_ROOT_PASSWORD' })!.command[2]!;
    expect(maria).toContain('--aria-pagecache-buffer-size=8M --key-buffer-size=8M');
    const pg = buildPasswordResetInitContainer({ ...baseArgs, catalogCode: 'postgresql', image: 'postgres:18', passwordEnvVar: 'POSTGRES_PASSWORD' })!.command[2]!;
    // Small buffers, and no library loaded or WAL archived while the login is put back.
    expect(pg).toContain("-c listen_addresses='' -c hba_file=$RESET_HBA -c shared_buffers=16MB -c max_connections=10 -c work_mem=1MB -c maintenance_work_mem=16MB -c shared_preload_libraries= -c archive_mode=off");
    const mongo = buildPasswordResetInitContainer({ ...baseArgs, catalogCode: 'mongodb-7', image: 'mongo:7.0', passwordEnvVar: 'MONGO_INITDB_ROOT_PASSWORD', passwordEnvVarUser: 'MONGO_INITDB_ROOT_USERNAME' })!.command[2]!;
    expect(mongo).toContain('--wiredTigerCacheSizeGB 0.25');
  });

  describe('MariaDB', () => {
    it('returns init container for mariadb with correct image and ALTER USER', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        catalogCode: 'mariadb',
        image: 'mariadb:11',
        passwordEnvVar: 'MARIADB_ROOT_PASSWORD',
      });

      expect(result).not.toBeNull();
      expect(result!.name).toBe('reset-root-password');
      expect(result!.image).toBe('mariadb:11');
      expect(result!.command[0]).toBe('sh');
      expect(result!.command[2]).toContain('mariadbd');
      expect(result!.command[2]).toContain('--skip-networking');
      expect(result!.command[2]).toContain('--skip-grant-tables');
      // root by socket only — no password to re-stamp, none to go stale.
      expect(result!.command[2]).toContain("ALTER USER 'root'@'localhost' IDENTIFIED VIA unix_socket");
      expect(result!.command[2]).not.toContain('MARIADB_ROOT_PASSWORD');
      expect(result!.command[2]).not.toContain('IDENTIFIED BY');
    });

    it('mounts the PVC at the correct path', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        catalogCode: 'mariadb',
        image: 'mariadb:11',
        passwordEnvVar: 'MARIADB_ROOT_PASSWORD',
      });

      const mount = result!.volumeMounts.find((m: { mountPath: string }) => m.mountPath === '/var/lib/mysql');
      expect(mount).toBeDefined();
      expect(mount!.subPath).toBe('database/mariadb/my-db');
    });

    it('skips if data directory marker is absent', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        catalogCode: 'mariadb',
        image: 'mariadb:11',
        passwordEnvVar: 'MARIADB_ROOT_PASSWORD',
      });

      expect(result!.command[2]).toContain('if [ ! -d');
    });
  });

  describe('MySQL', () => {
    it('returns init container for mysql with mysqld --skip-grant-tables', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        storagePath: 'database/mysql/my-db',
        catalogCode: 'mysql',
        image: 'mysql:8.4',
        passwordEnvVar: 'MYSQL_ROOT_PASSWORD',
      });

      expect(result).not.toBeNull();
      expect(result!.image).toBe('mysql:8.4');
      expect(result!.command[2]).toContain('mysqld');
      expect(result!.command[2]).toContain('--skip-networking');
      expect(result!.command[2]).toContain('--skip-grant-tables');
      // auth_socket: loaded by option in the temporary server, registered for the real one.
      expect(result!.command[2]).toContain('--plugin-load-add=auth_socket.so');
      expect(result!.command[2]).toContain("INSERT IGNORE INTO mysql.plugin (name, dl) VALUES ('auth_socket', 'auth_socket.so')");
      expect(result!.command[2]).toContain("ALTER USER 'root'@'localhost' IDENTIFIED WITH auth_socket");
      expect(result!.command[2]).not.toContain('MYSQL_ROOT_PASSWORD');
    });
  });

  describe('PostgreSQL', () => {
    it('returns init container for postgresql with pg_hba.conf trust method', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        storagePath: 'database/postgresql/my-db',
        catalogCode: 'postgresql',
        image: 'postgres:18',
        passwordEnvVar: 'POSTGRES_PASSWORD',
      });

      expect(result).not.toBeNull();
      expect(result!.image).toBe('postgres:18');
      expect(result!.command[2]).toContain('pg_hba.conf');
      expect(result!.command[2]).toContain('trust');
      // The configured superuser, whatever its name, loses its password.
      expect(result!.command[2]).toContain('SU="${POSTGRES_USER:-postgres}"');
      expect(result!.command[2]).toContain('ALTER ROLE CURRENT_USER PASSWORD NULL');
      expect(result!.command[2]).toContain('pg_ctl');
    });

    it('detects existing data via PG_VERSION file', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        storagePath: 'database/postgresql/my-db',
        catalogCode: 'postgresql',
        image: 'postgres:18',
        passwordEnvVar: 'POSTGRES_PASSWORD',
      });

      expect(result!.command[2]).toContain('PG_VERSION');
    });
  });

  describe('MongoDB', () => {
    it('returns init container for mongodb with no-auth mode', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        storagePath: 'database/mongodb-7/my-db',
        catalogCode: 'mongodb-7',
        image: 'mongo:7',
        passwordEnvVar: 'MONGO_INITDB_ROOT_PASSWORD',
        passwordEnvVarUser: 'MONGO_INITDB_ROOT_USERNAME',
      });

      expect(result).not.toBeNull();
      expect(result!.image).toBe('mongo:7');
      expect(result!.command[2]).toContain('mongod');
      expect(result!.command[2]).toContain('--bind_ip 127.0.0.1');
      expect(result!.command[2]).toContain('createUser');
    });

    it('recreates root restricted to logins from inside the pod', () => {
      const result = buildPasswordResetInitContainer({
        storagePath: 'database/mongodb-7/my-db', catalogCode: 'mongodb-7', image: 'mongo:7', volumeMountName: 'data',
        passwordEnvVar: 'MONGO_INITDB_ROOT_PASSWORD', passwordEnvVarUser: 'MONGO_INITDB_ROOT_USERNAME', cpuRequest: '100m', memoryRequest: '256Mi',
      });
      expect(result!.command[2]).toContain('authenticationRestrictions: [{ clientSource: ["127.0.0.1", "::1"] }]');
    });

    it('detects existing data via WiredTiger file', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        storagePath: 'database/mongodb-7/my-db',
        catalogCode: 'mongodb-7',
        image: 'mongo:7',
        passwordEnvVar: 'MONGO_INITDB_ROOT_PASSWORD',
        passwordEnvVarUser: 'MONGO_INITDB_ROOT_USERNAME',
      });

      expect(result!.command[2]).toContain('WiredTiger');
    });
  });

  describe('non-database entries', () => {
    it('returns null for non-database catalog codes', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        catalogCode: 'nginx-php',
        image: 'nginx:latest',
        passwordEnvVar: '',
      });

      expect(result).toBeNull();
    });

    it('returns null for empty passwordEnvVar', () => {
      const result = buildPasswordResetInitContainer({
        ...baseArgs,
        catalogCode: 'mariadb',
        image: 'mariadb:11',
        passwordEnvVar: '',
      });

      expect(result).toBeNull();
    });
  });

  // These scripts now run as an init container in front of EVERY database
  // deployment (service.ts arms reuseExistingData unconditionally), so a
  // failure here would crash-loop the pod and take the tenant's database
  // offline. Locking in the best-effort contract.
  describe('best-effort contract (never take the database down)', () => {
    const ENGINES = [
      { catalogCode: 'mariadb', image: 'mariadb:12', passwordEnvVar: 'MARIADB_ROOT_PASSWORD' },
      { catalogCode: 'mysql', image: 'mysql:8', passwordEnvVar: 'MYSQL_ROOT_PASSWORD' },
      { catalogCode: 'postgresql', image: 'postgres:18', passwordEnvVar: 'POSTGRES_PASSWORD' },
      { catalogCode: 'mongodb', image: 'mongo:7', passwordEnvVar: 'MONGO_INITDB_ROOT_PASSWORD' },
    ] as const;

    for (const engine of ENGINES) {
      it(`${engine.catalogCode}: never aborts on error and always exits 0`, () => {
        const script = buildPasswordResetInitContainer({ ...baseArgs, ...engine })!.command[2];

        // `set -e` would turn any single failed statement into a crash-looping
        // init container — i.e. an outage instead of a degraded SQL Manager.
        expect(script).not.toMatch(/^set -e$/m);
        expect(script.trimEnd().endsWith('exit 0')).toBe(true);
        expect(script).toContain('WARNING');
      });
    }

    it('mariadb/mysql recreate root@localhost if missing and drop every other root account', () => {
      for (const engine of [ENGINES[0], ENGINES[1]]) {
        const script = buildPasswordResetInitContainer({ ...baseArgs, ...engine })!.command[2];
        // A bare `ALTER USER 'root'@'%'` errors out when the account was
        // dropped, which used to abort the whole reset.
        expect(script).toContain("CREATE USER IF NOT EXISTS 'root'@'localhost'");
        expect(script).toContain("SELECT Host FROM mysql.user WHERE User = 'root' AND Host <> 'localhost'");
        expect(script).toContain("DROP USER IF EXISTS 'root'@'$H'");
      }
    });

    it('mariadb/mysql create the socket directory the entrypoint would have made', () => {
      for (const engine of [ENGINES[0], ENGINES[1]]) {
        const script = buildPasswordResetInitContainer({ ...baseArgs, ...engine })!.command[2];
        expect(script).toContain('mkdir -p');
      }
    });

    it('postgresql never writes into pg_hba.conf in place: every write is a whole file renamed over it', () => {
      const script = buildPasswordResetInitContainer({ ...baseArgs, ...ENGINES[2] })!.command[2];
      // A run cut off half-way must leave a whole file with the server's rules.
      expect(script).not.toMatch(/>>? *"\$(HBA|PGDATA\/pg_hba\.conf)"/);
      expect(script).toContain('mv -f "$NEW" "$HBA"');
      expect(script).toContain('trap cleanup EXIT');
    });
  });

  /**
   * The init container is charged against the tenant's ResourceQuota for the
   * pod's WHOLE lifetime — Kubernetes bills a pod
   * `max(sum(containers), max(initContainers))` — so asking for more than the
   * container it precedes silently eats quota nothing is using.
   *
   * A flat figure here charges every database below it the same, so mirroring
   * the fronted container is what keeps the init container free: with
   * init <= containers, `max(sum, init)` collapses to `sum`.
   */
  describe('resources mirror the container it fronts', () => {
    const forDb = (cpuRequest: string, memoryRequest: string) =>
      buildPasswordResetInitContainer({
        ...baseArgs,
        cpuRequest,
        memoryRequest,
        catalogCode: 'mariadb',
        image: 'mariadb:12',
        passwordEnvVar: 'MARIADB_ROOT_PASSWORD',
      })!;

    it('requests exactly the fronted container request, not a fixed 512Mi', () => {
      const result = forDb('100m', '400Mi');
      expect(result.resources.requests.memory).toBe('400Mi');
      expect(result.resources.requests.cpu).toBe('100m');
    });

    it('keeps memory request == limit (Guaranteed QoS, ADR-037)', () => {
      const result = forDb('100m', '400Mi');
      expect(result.resources.limits.memory).toBe(result.resources.requests.memory);
    });

    // The regression that shipped: any database under 512Mi was charged 512Mi,
    // which is why dropping that database from 400Mi to 350Mi moved the quota
    // not at all and returned a byte-identical error.
    it.each(['128Mi', '256Mi', '350Mi', '400Mi', '2Gi'])(
      'never exceeds the container it fronts (%s)',
      (memory) => {
        expect(forDb('100m', memory).resources.requests.memory).toBe(memory);
      },
    );
  });

  // The create path used a loose `.includes('PASSWORD')` while the redeploy
  // path used the strict one. On a MariaDB entry that generates both
  // MARIADB_PASSWORD (app user) and MARIADB_ROOT_PASSWORD, the loose matcher
  // could stamp the APP password onto root — leaving the platform locked out
  // of the database it just provisioned. One shared matcher now.
  describe('findAdminPasswordEnvVar', () => {
    it('picks the ROOT password even when an app-user password comes first', () => {
      expect(findAdminPasswordEnvVar([
        'MARIADB_PASSWORD', 'MARIADB_USER', 'MARIADB_ROOT_PASSWORD',
      ])).toBe('MARIADB_ROOT_PASSWORD');
    });

    it('never returns a non-admin password key', () => {
      expect(findAdminPasswordEnvVar(['MARIADB_PASSWORD', 'MARIADB_USER'])).toBeUndefined();
      expect(findAdminPasswordEnvVar(['APP_PASSWORD'])).toBeUndefined();
    });

    it('recognises every supported engine admin key', () => {
      expect(findAdminPasswordEnvVar(['MYSQL_ROOT_PASSWORD'])).toBe('MYSQL_ROOT_PASSWORD');
      expect(findAdminPasswordEnvVar(['POSTGRES_PASSWORD'])).toBe('POSTGRES_PASSWORD');
      expect(findAdminPasswordEnvVar(['MONGO_INITDB_ROOT_PASSWORD'])).toBe('MONGO_INITDB_ROOT_PASSWORD');
    });

    it('returns undefined for a non-database deployment', () => {
      expect(findAdminPasswordEnvVar(['APP_SECRET', 'SESSION_KEY'])).toBeUndefined();
    });
  });
});

/**
 * The PostgreSQL reset script, run for real by sh against a stand-in data
 * directory, with pg_ctl and psql stubbed. On lab staging a reset cut off
 * half-way (the node shut down while the pod started) left pg_hba.conf
 * trust-only, the next run backed that up over the real rules, and the
 * server answered no address but its own.
 */
describe('PostgreSQL reset script, run: the server keeps its pg_hba.conf rules', () => {
  const ORIGINAL = 'local all all scram-sha-256\nhost all all all scram-sha-256\n';
  const TRUST_ONLY = 'local all all trust\nhost all all 127.0.0.1/32 trust\nhost all all ::1/128 trust\n';
  const HEADER = '# platform: administrator login (local), before every rule below';
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  const script = buildPasswordResetInitContainer({
    storagePath: 'database/postgresql/db', volumeMountName: 'v', cpuRequest: '100m', memoryRequest: '256Mi',
    catalogCode: 'postgresql', image: 'postgres:18', passwordEnvVar: 'POSTGRES_PASSWORD',
  })!.command[2]!;

  /**
   * pg_ctl's start records its -o options, the rules file they name and the
   * server's pg_hba.conf at that moment; `onStart` runs then too (a signal).
   */
  function run(files: Record<string, string>, onStart = '') {
    const root = mkdtempSync(join(tmpdir(), 'pg-reset-'));
    dirs.push(root);
    const pgdata = join(root, 'mount', '18', 'docker');
    const bin = join(root, 'bin');
    mkdirSync(pgdata, { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(pgdata, 'PG_VERSION'), '18\n');
    for (const [name, body] of Object.entries(files)) writeFileSync(join(pgdata, name), body);
    writeFileSync(join(bin, 'pg_ctl'), [
      '#!/bin/sh',
      'for a in "$@"; do',
      '  case "$a" in *hba_file=*)',
      `    printf '%s' "$a" > "${root}/options"`,
      `    f=\${a#*hba_file=}; f=\${f%% *}; cat "$f" > "${root}/reset-rules"; cat "$PGDATA/pg_hba.conf" > "${root}/hba-while-running"`,
      `    ${onStart}`,
      '  ;; esac',
      'done',
      'exit 0',
    ].join('\n'));
    writeFileSync(join(bin, 'psql'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'pg_ctl'), 0o755);
    chmodSync(join(bin, 'psql'), 0o755);
    const r = spawnSync('sh', ['-c', script.replace('MOUNT=/var/lib/postgresql', `MOUNT=${join(root, 'mount')}`)], {
      env: { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}` }, encoding: 'utf8', timeout: 20_000,
    });
    const read = (f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');
    return {
      status: r.status,
      hba: readFileSync(join(pgdata, 'pg_hba.conf'), 'utf8'),
      left: readdirSync(pgdata).filter((f) => f !== 'PG_VERSION' && f !== 'pg_hba.conf'),
      options: read('options'), resetRules: read('reset-rules'), hbaWhileRunning: read('hba-while-running'),
    };
  }

  it('starts the temporary server on its own rules file and leaves the server\'s rules in place the whole time', () => {
    const r = run({ 'pg_hba.conf': ORIGINAL });
    expect(r.status).toBe(0);
    expect(r.options).toMatch(/hba_file=\S+\/pg_hba\.platform-reset\.conf/);
    expect(r.resetRules).toBe('local all all trust\n');
    // While the temporary server runs, pg_hba.conf already is the final file.
    expect(r.hbaWhileRunning).toContain(ORIGINAL);
    expect(r.hba).toBe(`${HEADER}\n${TRUST_ONLY}${ORIGINAL}`);
    expect(r.left).toEqual([]);
  });

  it('a second run changes nothing', () => {
    const first = run({ 'pg_hba.conf': ORIGINAL }).hba;
    expect(run({ 'pg_hba.conf': first }).hba).toBe(first);
  });

  it('puts back the rules an earlier version set aside and never restored', () => {
    // Cut off after it wrote the trust-only file: the real rules sat in .bak.
    const r = run({ 'pg_hba.conf': TRUST_ONLY, 'pg_hba.conf.bak': ORIGINAL });
    expect(r.status).toBe(0);
    expect(r.hba).toBe(`${HEADER}\n${TRUST_ONLY}${ORIGINAL}`);
    expect(r.left).toEqual([]);
  });

  it('stopped by SIGTERM while the temporary server runs: exits 0, rules in place, nothing left behind', () => {
    const r = run({ 'pg_hba.conf': ORIGINAL }, 'kill -TERM $PPID');
    expect(r.status).toBe(0);
    expect(r.hba).toContain(ORIGINAL);
    expect(r.left).toEqual([]);
  });
});
