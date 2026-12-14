import { describe, it, expect, vi, beforeEach } from 'vitest';

// Shared mock exec function accessible by both mock and test code
const mockExecFn = vi.fn();

// Mock @kubernetes/client-node before importing db-manager.
// Vitest 4 requires real classes here — a plain vi.fn(() => ({...}))
// factory is not callable with `new`, so we use class declarations.
vi.mock('@kubernetes/client-node', () => {
  class MockKubeConfig {
    loadFromFile = vi.fn();
    loadFromCluster = vi.fn();
  }
  class MockExec {
    exec = mockExecFn;
  }
  return { KubeConfig: MockKubeConfig, Exec: MockExec };
});

import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import {
  buildDbContext,
  listDatabases,
  createDatabase,
  listUsers,
  createUser,
  dropUser,
  setUserPassword,
  executeQuery,
  listTables,
  listTablesWithSize,
  describeTable,
  browseTable,
  countRows,
  exportDatabase,
  importSql,
  exportDatabaseToPvc,
  dropDatabase,
  refuseSystemDatabaseExport,
} from './db-manager.js';

function createMockK8s(pods: Array<{ name: string; phase: string; deleting?: boolean }>): K8sClients {
  return {
    core: {
      listNamespacedPod: vi.fn().mockResolvedValue({
        items: pods.map((p) => ({
          metadata: { name: p.name, ...(p.deleting ? { deletionTimestamp: '2026-01-01T00:00:00Z' } : {}) },
          status: { phase: p.phase },
        })),
      }),
    },
    apps: {} as K8sClients['apps'],
    networking: {} as K8sClients['networking'],
    custom: {} as K8sClients['custom'],
  } as unknown as K8sClients;
}

function setupExecSuccess(stdout: string, stderr = '') {
  mockExecFn.mockImplementation(
    (
      _ns: string,
      _pod: string,
      _container: string,
      _command: string[],
      stdoutStream: NodeJS.WritableStream,
      stderrStream: NodeJS.WritableStream,
      _stdin: null,
      _tty: boolean,
      callback: (status: Record<string, unknown>) => void,
    ) => {
      if (stdout) stdoutStream.write(Buffer.from(stdout));
      if (stderr) stderrStream.write(Buffer.from(stderr));
      setTimeout(() => callback({ status: 'Success' }), 0);
      return Promise.resolve({} as unknown);
    },
  );
}

function setupExecFailure(stderr: string) {
  mockExecFn.mockImplementation(
    (
      _ns: string,
      _pod: string,
      _container: string,
      _command: string[],
      _stdoutStream: NodeJS.WritableStream,
      stderrStream: NodeJS.WritableStream,
      _stdin: null,
      _tty: boolean,
      callback: (status: Record<string, unknown>) => void,
    ) => {
      stderrStream.write(Buffer.from(stderr));
      setTimeout(() => callback({ status: 'Failure' }), 0);
      return Promise.resolve({} as unknown);
    },
  );
}

describe('db-manager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('buildDbContext', () => {
    it('should detect mariadb engine from catalog entry runtime', async () => {
      const k8s = createMockK8s([{ name: 'mydb-0', phase: 'Running' }]);

      const ctx = await buildDbContext(
        k8s,
        '/tmp/kubeconfig',
        'tenant-abc',
        'mydb',
        { runtime: 'mariadb', code: 'mariadb' },
        { MARIADB_ROOT_PASSWORD: 'secret123' },
      );

      expect(ctx.engine).toBe('mariadb');
      expect(ctx.rootPassword).toBe('secret123');
      expect(ctx.podName).toBe('mydb-0');
      expect(ctx.containerName).toBe('mariadb');
      expect(ctx.namespace).toBe('tenant-abc');
    });

    it('takes the new pod during a redeploy, not the one being replaced (still Running until it stops)', async () => {
      const k8s = createMockK8s([
        { name: 'mydb-old', phase: 'Running', deleting: true },
        { name: 'mydb-new', phase: 'Running' },
      ]);
      const ctx = await buildDbContext(k8s, undefined, 'tenant-abc', 'mydb', { runtime: 'mariadb', code: 'mariadb' }, {});
      expect(ctx.podName).toBe('mydb-new');
    });

    it('still takes the pod being replaced when it is the only one running', async () => {
      const k8s = createMockK8s([
        { name: 'mydb-old', phase: 'Running', deleting: true },
        { name: 'mydb-new', phase: 'Pending' },
      ]);
      const ctx = await buildDbContext(k8s, undefined, 'tenant-abc', 'mydb', { runtime: 'mariadb', code: 'mariadb' }, {});
      expect(ctx.podName).toBe('mydb-old');
    });

    it('should detect postgresql engine', async () => {
      const k8s = createMockK8s([{ name: 'pgdb-0', phase: 'Running' }]);

      const ctx = await buildDbContext(
        k8s,
        undefined,
        'tenant-abc',
        'pgdb',
        { runtime: 'postgresql', code: 'postgresql' },
        {},
      );

      expect(ctx.engine).toBe('postgresql');
      expect(ctx.rootPassword).toBe('');
    });

    it('should detect postgres alias', async () => {
      const k8s = createMockK8s([{ name: 'pgdb-0', phase: 'Running' }]);

      const ctx = await buildDbContext(
        k8s,
        undefined,
        'tenant-abc',
        'pgdb',
        { runtime: 'postgres', code: 'postgres' },
        {},
      );

      expect(ctx.engine).toBe('postgresql');
    });

    it('should detect mysql engine', async () => {
      const k8s = createMockK8s([{ name: 'mysql-0', phase: 'Running' }]);

      const ctx = await buildDbContext(
        k8s,
        undefined,
        'tenant-abc',
        'mysql-inst',
        { runtime: 'mysql', code: 'mysql' },
        { MYSQL_ROOT_PASSWORD: 'mysecret' },
      );

      expect(ctx.engine).toBe('mysql');
      expect(ctx.rootPassword).toBe('mysecret');
    });

    it('should throw for unsupported engine', async () => {
      const k8s = createMockK8s([{ name: 'redis-0', phase: 'Running' }]);

      await expect(
        buildDbContext(k8s, undefined, 'tenant-abc', 'redis', { runtime: 'redis', code: 'redis' }, {}),
      ).rejects.toThrow('not supported for management');
    });

    it('should throw when no running pod found', async () => {
      const k8s = createMockK8s([{ name: 'mydb-0', phase: 'Pending' }]);

      await expect(
        buildDbContext(k8s, undefined, 'tenant-abc', 'mydb', { runtime: 'mariadb', code: 'mariadb' }, {}),
      ).rejects.toThrow('No running pod found');
    });

    it('should throw when no pods at all', async () => {
      const k8s = createMockK8s([]);

      await expect(
        buildDbContext(k8s, undefined, 'tenant-abc', 'mydb', { runtime: 'mariadb', code: 'mariadb' }, {}),
      ).rejects.toThrow('No running pod found');
    });

    it('multi-component lookup uses component label to disambiguate the DB pod', async () => {
      // Deployer labels every pod in the deployment with `app=my-wp2` plus
      // `component=<componentName>`. DB-manager must pin both so it doesn't
      // pick the wordpress pod when asked for the mariadb one.
      const listSpy = vi.fn().mockResolvedValue({
        items: [{ metadata: { name: 'my-wp2-mariadb-xyz' }, status: { phase: 'Running' } }],
      });
      const k8s = { core: { listNamespacedPod: listSpy }, apps: {}, networking: {}, custom: {} } as unknown as K8sClients;

      await buildDbContext(
        k8s, undefined, 'ns-xyz', 'my-wp2',
        { runtime: undefined, code: 'wordpress' },
        { MARIADB_ROOT_PASSWORD: 's3cr3t' },
        'mariadb', 'mariadb',
      );
      const args = listSpy.mock.calls[0][0];
      expect(args.namespace).toBe('ns-xyz');
      expect(args.labelSelector).toBe('app=my-wp2,component=mariadb');
    });
  });

  describe('listDatabases', () => {
    it('should list mysql databases excluding system databases', async () => {
      setupExecSuccess('information_schema\nmysql\nperformance_schema\nsys\nmyapp_db\ntest_db');

      const ctx = {
        kubeconfigPath: '/tmp/kubeconfig',
        namespace: 'tenant-abc',
        podName: 'mydb-0',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'secret',
      };

      const dbs = await listDatabases(ctx);
      expect(dbs).toEqual([{ name: 'myapp_db' }, { name: 'test_db' }]);
    });

    it('should list postgresql databases excluding postgres', async () => {
      setupExecSuccess('myapp_db\ntest_db');

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'tenant-abc',
        podName: 'pgdb-0',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
      };

      const dbs = await listDatabases(ctx);
      expect(dbs).toEqual([{ name: 'myapp_db' }, { name: 'test_db' }]);
    });

    it('should return empty array when no user databases exist', async () => {
      setupExecSuccess('information_schema\nmysql\nperformance_schema\nsys');

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const dbs = await listDatabases(ctx);
      expect(dbs).toEqual([]);
    });
  });

  describe('createDatabase', () => {
    it('should reject invalid database names', async () => {
      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      await expect(createDatabase(ctx, 'my-db')).rejects.toThrow('Invalid database name');
      await expect(createDatabase(ctx, '123abc')).rejects.toThrow('Invalid database name');
      await expect(createDatabase(ctx, 'a'.repeat(65))).rejects.toThrow('Invalid database name');
      await expect(createDatabase(ctx, '')).rejects.toThrow('Invalid database name');
    });

    it('should accept valid database names for mariadb', async () => {
      setupExecSuccess('');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      await expect(createDatabase(ctx, 'my_database')).resolves.toBeUndefined();
    });

    it('should accept valid database names for postgresql', async () => {
      // PG needs two exec calls: SELECT check + CREATE
      let callCount = 0;
      mockExecFn.mockImplementation(
        (
          _ns: string,
          _pod: string,
          _container: string,
          _command: string[],
          stdoutStream: NodeJS.WritableStream,
          _stderrStream: NodeJS.WritableStream,
          _stdin: null,
          _tty: boolean,
          callback: (status: Record<string, unknown>) => void,
        ) => {
          // First call: check if db exists (return empty = doesn't exist)
          // Second call: create db
          if (callCount === 0) {
            // empty stdout means db doesn't exist
          }
          callCount++;
          setTimeout(() => callback({ status: 'Success' }), 0);
          return Promise.resolve({} as unknown);
        },
      );

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
      };

      await expect(createDatabase(ctx, 'new_db')).resolves.toBeUndefined();
    });
  });

  describe('listUsers', () => {
    it('should list mysql users excluding system users', async () => {
      // First call: SELECT User, Host FROM mysql.user
      // Second call (may try mariadb binary first, then mysql): SELECT User, Db FROM mysql.db
      let callCount = 0;
      mockExecFn.mockImplementation(
        (
          _ns: string,
          _pod: string,
          _container: string,
          command: string[],
          stdoutStream: NodeJS.WritableStream,
          stderrStream: NodeJS.WritableStream,
          _stdin: null,
          _tty: boolean,
          callback: (status: Record<string, unknown>) => void,
        ) => {
          callCount++;
          const sql = command.find((c) => c.includes('SELECT'));
          const stdout = sql?.includes('mysql.db')
            ? 'app_user\tmy_database\nreader\tother_db'
            : 'root\t%\nmariadb.sys\tlocalhost\napp_user\t%\nreader\t%';
          stdoutStream.write(Buffer.from(stdout));
          setTimeout(() => callback({ status: 'Success' }), 0);
          return Promise.resolve({} as unknown);
        },
      );

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const users = await listUsers(ctx);
      expect(users).toEqual([
        { username: 'app_user', host: '%', databases: ['my_database'] },
        { username: 'reader', host: '%', databases: ['other_db'] },
      ]);
    });

    it('should list postgresql users', async () => {
      let callCount = 0;
      mockExecFn.mockImplementation(
        (
          _ns: string,
          _pod: string,
          _container: string,
          command: string[],
          stdoutStream: NodeJS.WritableStream,
          _stderrStream: NodeJS.WritableStream,
          _stdin: null,
          _tty: boolean,
          callback: (status: Record<string, unknown>) => void,
        ) => {
          callCount++;
          const sql = command.find((c) => c.includes('SELECT') || c.includes('select'));
          let stdout = '';
          if (sql?.includes('pg_user')) {
            stdout = 'app_user\nreader';
          } else if (sql?.includes('pg_database')) {
            stdout = 'test_db';
          } else if (sql?.includes('has_database_privilege')) {
            stdout = 't';
          }
          stdoutStream.write(Buffer.from(stdout));
          setTimeout(() => callback({ status: 'Success' }), 0);
          return Promise.resolve({} as unknown);
        },
      );

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
      };

      const users = await listUsers(ctx);
      expect(users).toEqual([
        { username: 'app_user', host: '*', databases: ['test_db'] },
        { username: 'reader', host: '*', databases: ['test_db'] },
      ]);
    });
  });

  describe('createUser', () => {
    it('should reject invalid usernames', async () => {
      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
        rootUsername: 'root',
      };

      await expect(createUser(ctx, 'user-name', 'pass')).rejects.toThrow('Invalid username');
      await expect(createUser(ctx, '', 'pass')).rejects.toThrow('Invalid username');
    });

    it('should reject invalid database names in grant', async () => {
      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
        rootUsername: 'root',
      };

      // The grant names an EXISTING database, so any name it holds is fine — quoted.
      setupExecSuccess('');
      await createUser(ctx, 'good_user', 'pass', '2024-school');
      const grant = mockExecFn.mock.calls.map((c) => (c[3] as string[]).find((a) => a.startsWith('GRANT'))).find(Boolean);
      expect(grant).toBe("GRANT ALL PRIVILEGES ON `2024-school`.* TO 'good_user'@'%'");
      await expect(createUser(ctx, 'good_user', 'pass', 'a\0b')).rejects.toThrow('Invalid database name');
    });

    it('should create user with database grant for mysql', async () => {
      setupExecSuccess('');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
        rootUsername: 'root',
      };

      await expect(createUser(ctx, 'new_user', 'pass123', 'mydb')).resolves.toBeUndefined();

      // Assert the STATEMENTS, not the call count. The previous version
      // asserted "3 calls", which says nothing about whether the password was
      // applied or the grant issued — and it broke the moment a genuinely
      // necessary statement was added.
      // The SQL lives inside the k8s exec command array, not the last arg
      // (which is the status callback) — stringify the whole call.
      const sql = mockExecFn.mock.calls
        .map((c: unknown[]) => c.map(a => (typeof a === 'function' ? '' : JSON.stringify(a))).join(' '))
        .join('\n');
      expect(sql).toContain("CREATE USER IF NOT EXISTS 'new_user'@'%'");
      // ALTER is load-bearing: CREATE ... IF NOT EXISTS is a NO-OP for an
      // existing user, so without this the caller's password is never applied
      // while still being returned to the panel and displayed.
      expect(sql).toContain("ALTER USER 'new_user'@'%' IDENTIFIED BY 'pass123'");
      expect(sql).toContain('GRANT ALL PRIVILEGES ON `mydb`.* TO \'new_user\'@\'%\'');
      expect(sql).toContain('FLUSH PRIVILEGES');
    });

    it('grants ALL on each tenant database and on the db_ prefix — never *.* — when no database is given (the panel\'s "All databases")', async () => {
      const hex = (n: string): string => Buffer.from(n).toString('hex');
      mockExecFn.mockImplementation((
        _ns: string, _pod: string, _c: string, command: string[],
        out: NodeJS.WritableStream, _err: NodeJS.WritableStream, _in: null, _tty: boolean,
        cb: (s: Record<string, unknown>) => void,
      ) => {
        const sql = command[command.indexOf('-e') + 1] ?? '';
        // information_schema and mysql are the server's own; `my_app` has a wildcard in its name.
        if (sql.includes('information_schema.SCHEMATA')) out.write(Buffer.from(['information_schema', 'mysql', 'shop', 'my_app'].map(hex).join('\n')));
        setTimeout(() => cb({ status: 'Success' }), 0);
        return Promise.resolve({});
      });
      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
        rootUsername: 'root',
      };

      await expect(createUser(ctx, 'all_user', 'pass123')).resolves.toBeUndefined();

      // Omitting the database used to fall through granting NOTHING, leaving
      // `GRANT USAGE ON *.*` — which means no privileges — so the account could
      // authenticate and then be denied on every database.
      const statements = mockExecFn.mock.calls.map((c: unknown[]) => { const argv = c[3] as string[]; return argv[argv.indexOf('-e') + 1]!; });
      const grant = statements.find((s) => s.startsWith('GRANT'))!;
      // `ALL ON *.*` includes CREATE USER and the system schema: such an
      // account could change root itself.
      expect(statements.join('\n')).not.toContain('ON *.*');
      expect(statements.join('\n')).not.toContain('CREATE ROLE');
      expect(grant.split('; ')).toEqual([
        "GRANT ALL PRIVILEGES ON `db\\_%`.* TO 'all_user'@'%'",
        "GRANT ALL PRIVILEGES ON `shop`.* TO 'all_user'@'%'",
        "GRANT ALL PRIVILEGES ON `my\\_app`.* TO 'all_user'@'%'",
      ]);
      expect(statements.at(-1)).toBe('FLUSH PRIVILEGES');
    });

    it.each([
      ['root', 'mariadb', 'root'],
      ['ROOT', 'mariadb', 'root'],
      ['dbadmin', 'mariadb', 'root'],
      ['dbadmin_insula', 'mariadb', 'root'],
      ['dbadmin_abc123', 'mariadb', 'root'],
      ['insula_socket_probe', 'mysql', 'root'],
      ['healthcheck', 'mariadb', 'root'],
      ['postgres', 'postgresql', 'myapp'],
      ['myapp', 'postgresql', 'myapp'],
      ['rootadm', 'mongodb', 'rootadm'],
    ] as const)('refuses to create %s (%s) with 409 RESERVED_ACCOUNT_NAME', async (username, engine, rootUsername) => {
      setupExecSuccess('');
      const ctx = { kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'c', engine, rootPassword: 'pw', rootUsername };
      await expect(createUser(ctx, username, 'pass')).rejects.toMatchObject({ code: 'RESERVED_ACCOUNT_NAME', status: 409 });
      expect(mockExecFn).not.toHaveBeenCalled();
    });

    it('does not take an ordinary name that merely starts like a reserved one', async () => {
      setupExecSuccess('');
      const ctx = { kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'c', engine: 'mariadb' as const, rootPassword: 'pw', rootUsername: 'root' };
      await expect(createUser(ctx, 'dbadministrator', 'pass', 'mydb')).resolves.toBeUndefined();
      await expect(createUser(ctx, 'rooted', 'pass', 'mydb')).resolves.toBeUndefined();
    });

    it.each([['mariadb', 'mysql'], ['mysql', 'sys'], ['mariadb', 'information_schema'], ['mariadb', 'PERFORMANCE_SCHEMA'], ['postgresql', 'template1'], ['mongodb', 'admin']] as const)(
      'refuses to grant on the server\'s own database (%s / %s) in createUser',
      async (engine, database) => {
        setupExecSuccess('');
        const ctx = { kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'c', engine, rootPassword: 'pw', rootUsername: 'root' };
        await expect(createUser(ctx, 'app_user', 'pass', database)).rejects.toMatchObject({ code: 'RESERVED_DATABASE_NAME', status: 400 });
        expect(mockExecFn).not.toHaveBeenCalled();
      },
    );
  });

  describe('refuseSystemDatabaseExport', () => {
    it.each([['mariadb', 'mysql'], ['mysql', 'Performance_Schema'], ['postgresql', 'template1'], ['postgresql', 'template0'], ['mongodb', 'admin'], ['mongodb', 'config']])(
      'refuses %s / %s', (engine, name) => {
        expect(() => refuseSystemDatabaseExport(engine, name)).toThrow(expect.objectContaining({ code: 'RESERVED_DATABASE_NAME' }));
      });

    it('PostgreSQL\'s postgres is a plain database that may hold tenant data: it exports', () => {
      expect(() => refuseSystemDatabaseExport('postgresql', 'postgres')).not.toThrow();
      expect(() => refuseSystemDatabaseExport('postgresql', 'POSTGRES')).not.toThrow();
    });

    it('ordinary names pass', () => {
      expect(() => refuseSystemDatabaseExport('mariadb', 'shop')).not.toThrow();
    });
  });

  describe('reserved accounts and databases elsewhere', () => {
    it.each([['mariadb', 'mysql'], ['postgresql', 'postgres'], ['mongodb', 'admin']] as const)('dropDatabase refuses the server\'s own database (%s / %s)', async (engine, name) => {
      setupExecSuccess('');
      const c = { kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'c', engine, rootPassword: 'pw', rootUsername: 'root' };
      await expect(dropDatabase(c, name)).rejects.toMatchObject({ code: 'RESERVED_DATABASE_NAME' });
      expect(mockExecFn).not.toHaveBeenCalled();
    });

    const base = { kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'c', rootPassword: 'pw' };

    it.each([
      ['dropUser', (c: Parameters<typeof dropUser>[0]) => dropUser(c, 'dbadmin')],
      ['setUserPassword', (c: Parameters<typeof setUserPassword>[0]) => setUserPassword(c, 'root', 'x')],
    ])('%s refuses a reserved account before running anything', async (_n, call) => {
      setupExecSuccess('');
      await expect(call({ ...base, engine: 'mariadb', rootUsername: 'root' })).rejects.toMatchObject({ code: 'RESERVED_ACCOUNT_NAME', status: 409 });
      expect(mockExecFn).not.toHaveBeenCalled();
    });

    it('refuses the PostgreSQL superuser by its configured name', async () => {
      setupExecSuccess('');
      await expect(setUserPassword({ ...base, engine: 'postgresql', rootUsername: 'myapp' }, 'MyApp', 'x'))
        .rejects.toMatchObject({ code: 'RESERVED_ACCOUNT_NAME' });
      expect(mockExecFn).not.toHaveBeenCalled();
    });

    it.each([['mariadb', 'MySQL'], ['mysql', 'sys'], ['postgresql', 'postgres'], ['postgresql', 'template0'], ['mongodb', 'local'], ['mongodb', 'config']] as const)(
      'createDatabase refuses the server\'s own database (%s / %s)',
      async (engine, name) => {
        setupExecSuccess('');
        await expect(createDatabase({ ...base, engine, rootUsername: 'root' }, name)).rejects.toMatchObject({ code: 'RESERVED_DATABASE_NAME', status: 400 });
        expect(mockExecFn).not.toHaveBeenCalled();
      },
    );
  });

  describe('dropUser', () => {
    it('should validate username before dropping', async () => {
      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
        rootUsername: 'root',
      };

      await expect(dropUser(ctx, 'invalid-user')).rejects.toThrow('Invalid username');
    });

    it('should drop valid user for mysql', async () => {
      setupExecSuccess('');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
        rootUsername: 'root',
      };

      await expect(dropUser(ctx, 'old_user')).resolves.toBeUndefined();
    });
  });

  describe('setUserPassword', () => {
    it('should execute password change for mysql', async () => {
      // The host lookup answers '%' (every call gets the same stdout here).
      setupExecSuccess('%');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
        rootUsername: 'root',
      };

      await expect(setUserPassword(ctx, 'app_user', 'new_pass')).resolves.toBeUndefined();
      // host lookup + ALTER USER + FLUSH PRIVILEGES
      expect(mockExecFn).toHaveBeenCalledTimes(3);
    });

    it('should execute password change for postgresql', async () => {
      setupExecSuccess('');

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
        rootUsername: 'postgres',
      };

      await expect(setUserPassword(ctx, 'app_user', 'new_pass')).resolves.toBeUndefined();
      expect(mockExecFn).toHaveBeenCalledTimes(1);
    });
  });

  describe('exec error handling', () => {
    it('should throw when pod exec fails', async () => {
      setupExecFailure('ERROR 1045 (28000): Access denied');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'wrong',
      };

      await expect(listDatabases(ctx)).rejects.toThrow();
    });

    it('should fall back to mysql binary when mariadb binary is not found', async () => {
      let callCount = 0;
      mockExecFn.mockImplementation(
        (
          _ns: string,
          _pod: string,
          _container: string,
          command: string[],
          stdoutStream: NodeJS.WritableStream,
          _stderrStream: NodeJS.WritableStream,
          _stdin: unknown,
          _tty: boolean,
          callback: (status: Record<string, unknown>) => void,
        ) => {
          callCount++;
          if (command[0] === 'mariadb') {
            // Simulate binary not found
            setTimeout(() => callback({
              status: 'Failure',
              message: 'OCI runtime exec failed: exec failed: unable to start container process: exec: "mariadb": executable file not found in $PATH',
            }), 0);
            return Promise.resolve({} as unknown);
          }
          // mysql binary succeeds
          stdoutStream.write(Buffer.from('myapp_db'));
          setTimeout(() => callback({ status: 'Success' }), 0);
          return Promise.resolve({} as unknown);
        },
      );

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mysql',
        engine: 'mysql' as const,
        rootPassword: 'pw',
      };

      const dbs = await listDatabases(ctx);
      expect(dbs).toEqual([{ name: 'myapp_db' }]);
      expect(callCount).toBe(2);
    });

    it('should NOT fall back when mariadb binary exists but SQL fails', async () => {
      mockExecFn.mockImplementation(
        (
          _ns: string,
          _pod: string,
          _container: string,
          _command: string[],
          _stdoutStream: NodeJS.WritableStream,
          _stderrStream: NodeJS.WritableStream,
          _stdin: unknown,
          _tty: boolean,
          callback: (status: Record<string, unknown>) => void,
        ) => {
          // Simulate an actual SQL error (not binary-not-found)
          setTimeout(() => callback({
            status: 'Failure',
            message: 'ERROR 1045 (28000): Access denied for user',
          }), 0);
          return Promise.resolve({} as unknown);
        },
      );

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'wrong',
      };

      // Should throw the original error, not silently retry with mysql
      await expect(listDatabases(ctx)).rejects.toThrow('Access denied');
      // Only one call — no fallback
      expect(mockExecFn).toHaveBeenCalledTimes(1);
    });

    it('should fall back to mysqldump when mariadb-dump is not found for export', async () => {
      let callCount = 0;
      mockExecFn.mockImplementation(
        (
          _ns: string,
          _pod: string,
          _container: string,
          command: string[],
          stdoutStream: NodeJS.WritableStream,
          _stderrStream: NodeJS.WritableStream,
          _stdin: unknown,
          _tty: boolean,
          callback: (status: Record<string, unknown>) => void,
        ) => {
          callCount++;
          if (command[0] === 'mariadb-dump') {
            setTimeout(() => callback({
              status: 'Failure',
              message: 'executable file not found in $PATH',
            }), 0);
            return Promise.resolve({} as unknown);
          }
          // mysqldump succeeds
          stdoutStream.write(Buffer.from('-- MySQL dump\nCREATE TABLE t (id INT);'));
          setTimeout(() => callback({ status: 'Success' }), 0);
          return Promise.resolve({} as unknown);
        },
      );

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mysql',
        engine: 'mysql' as const,
        rootPassword: 'pw',
      };

      const dump = await exportDatabase(ctx, 'mydb');
      expect(dump).toContain('CREATE TABLE');
      expect(callCount).toBe(2);
    });
  });

  // ─── Query Execution Tests ──────────────────────────────────────────────

  describe('executeQuery', () => {
    const mariaCtx = {
      kubeconfigPath: '/tmp/kc',
      namespace: 'ns',
      podName: 'pod',
      containerName: 'mariadb',
      engine: 'mariadb' as const,
      rootPassword: 'pw',
    };

    const pgCtx = {
      kubeconfigPath: undefined,
      namespace: 'ns',
      podName: 'pod',
      containerName: 'postgresql',
      engine: 'postgresql' as const,
      rootPassword: '',
    };

    it('should parse mysql --batch output into columns and rows', async () => {
      // --batch output: header row + tab-separated data (with column names)
      setupExecSuccess('id\tname\temail\n1\tAlice\talice@example.com\n2\tBob\tbob@example.com');

      const result = await executeQuery(mariaCtx, 'mydb', 'SELECT * FROM users');

      expect(result.columns).toEqual(['id', 'name', 'email']);
      expect(result.rows).toEqual([
        ['1', 'Alice', 'alice@example.com'],
        ['2', 'Bob', 'bob@example.com'],
      ]);
      expect(result.rowCount).toBe(2);
      expect(result.executionTimeMs).toBeGreaterThanOrEqual(0);
      expect(result.error).toBeUndefined();
    });

    it('should parse postgresql --csv output into columns and rows', async () => {
      setupExecSuccess('id,name,email\n1,Alice,alice@example.com\n2,Bob,bob@example.com');

      const result = await executeQuery(pgCtx, 'mydb', 'SELECT * FROM users');

      expect(result.columns).toEqual(['id', 'name', 'email']);
      expect(result.rows).toEqual([
        ['1', 'Alice', 'alice@example.com'],
        ['2', 'Bob', 'bob@example.com'],
      ]);
      expect(result.rowCount).toBe(2);
    });

    it('should handle csv output with quoted fields containing commas', async () => {
      setupExecSuccess('id,name,bio\n1,"Smith, John","A man, a plan"');

      const result = await executeQuery(pgCtx, 'mydb', 'SELECT * FROM users');

      expect(result.columns).toEqual(['id', 'name', 'bio']);
      expect(result.rows).toEqual([
        ['1', 'Smith, John', 'A man, a plan'],
      ]);
    });

    it('should handle csv output with escaped quotes', async () => {
      setupExecSuccess('id,value\n1,"He said ""hello"""');

      const result = await executeQuery(pgCtx, 'mydb', 'SELECT * FROM data');

      expect(result.columns).toEqual(['id', 'value']);
      expect(result.rows).toEqual([
        ['1', 'He said "hello"'],
      ]);
    });

    it('should return empty result for empty output', async () => {
      setupExecSuccess('');

      const result = await executeQuery(mariaCtx, 'mydb', 'DELETE FROM users WHERE 1=0');

      expect(result.columns).toEqual([]);
      expect(result.rows).toEqual([]);
      expect(result.rowCount).toBe(0);
    });

    it('should return error result when exec fails non-fatally', async () => {
      // Simulate a failure that returns an error in the result
      setupExecFailure('ERROR 1146 (42S02): Table does not exist');

      const result = await executeQuery(mariaCtx, 'mydb', 'SELECT * FROM nonexistent');

      // The error is captured in the result
      expect(result.error).toBeDefined();
      expect(result.rowCount).toBe(0);
    });

    it('should reject queries exceeding max length', async () => {
      const longQuery = 'SELECT ' + 'x'.repeat(1_048_576);

      await expect(
        executeQuery(mariaCtx, 'mydb', longQuery),
      ).rejects.toThrow('exceeds maximum length');
    });

    // A write prints no rows, so the count has to come from the engine: the
    // panel used to report the number of result rows, "0 rows affected" for
    // every UPDATE. The mock answers the way each client was measured to,
    // with the marker the command carries.
    describe('affected rows', () => {
      const markerIn = (command: string[]): string =>
        command.join(' ').match(/insula_affected_[0-9a-f]{16}/)?.[0] ?? 'no-marker';

      function answer(render: (marker: string, command: string[]) => string): void {
        mockExecFn.mockImplementation(
          (
            _ns: string, _pod: string, _container: string, command: string[],
            stdoutStream: NodeJS.WritableStream, _stderr: NodeJS.WritableStream,
            _stdin: null, _tty: boolean, callback: (status: Record<string, unknown>) => void,
          ) => {
            stdoutStream.write(Buffer.from(render(markerIn(command), command)));
            setTimeout(() => callback({ status: 'Success' }), 0);
            return Promise.resolve({} as unknown);
          },
        );
      }

      it('reports the rows a MariaDB UPDATE changed', async () => {
        answer((m) => `${m}\n1\n`);
        const result = await executeQuery(mariaCtx, 'school', "UPDATE app_settings SET value = '/srv' WHERE name = 'absolutePath'");
        expect(result.affectedRows).toBe(1);
        expect(result.columns).toEqual([]);
        expect(result.rows).toEqual([]);
      });

      it('reports 0 for a MariaDB UPDATE that set the value the row already held', async () => {
        answer((m) => `${m}\n0\n`);
        const result = await executeQuery(mariaCtx, 'school', "UPDATE app_settings SET value = '/srv' WHERE name = 'absolutePath'");
        expect(result.affectedRows).toBe(0);
      });

      it('keeps a MariaDB result set whole and reports no write count for it', async () => {
        answer((m) => `name\tvalue\nabsolutePath\t/srv\n${m}\n-1\n`);
        const result = await executeQuery(mariaCtx, 'school', 'SELECT name, value FROM app_settings');
        expect(result.columns).toEqual(['name', 'value']);
        expect(result.rows).toEqual([['absolutePath', '/srv']]);
        expect(result.rowCount).toBe(1);
        expect(result.affectedRows).toBeUndefined();
      });

      it('tells an empty MariaDB SELECT from a write', async () => {
        // An empty result set prints no header at all; only ROW_COUNT() = -1 says it was a read.
        answer((m) => `${m}\n-1\n`);
        const result = await executeQuery(mariaCtx, 'school', 'SELECT * FROM app_settings WHERE 0');
        expect(result.columns).toEqual([]);
        expect(result.affectedRows).toBeUndefined();
      });

      it('ends a trailing comment before the count statement', async () => {
        answer((m) => `${m}\n1\n`);
        await executeQuery(mariaCtx, 'school', 'DELETE FROM t WHERE id = 1; -- one row');
        const sqlArg = (mockExecFn.mock.calls[0][3] as string[]).find((a) => a.startsWith('USE ')) ?? '';
        expect(sqlArg).toMatch(/-- one row\n;\nSELECT ROW_COUNT\(\) AS `insula_affected_[0-9a-f]{16}`$/);
      });

      it('leaves a script that changes the client DELIMITER alone', async () => {
        answer(() => '');
        const script = 'DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; END //';
        const result = await executeQuery(mariaCtx, 'school', script);
        const sqlArg = (mockExecFn.mock.calls[0][3] as string[]).find((a) => a.startsWith('USE ')) ?? '';
        expect(sqlArg).toBe(`USE \`school\`; ${script}`);
        expect(result.affectedRows).toBeUndefined();
      });

      it('runs psql quietly, so the UPDATE status line is not read as a column', async () => {
        answer((m) => `${m} 3\n`);
        const result = await executeQuery(pgCtx, 'mydb', "UPDATE s SET value = 'x'");
        const command = mockExecFn.mock.calls[0][3] as string[];
        expect(command).toContain('-q');
        expect(command.at(-2)).toMatch(/^\\echo insula_affected_[0-9a-f]{16} :ROW_COUNT$/);
        expect(result.columns).toEqual([]);
        expect(result.affectedRows).toBe(3);
      });

      it('keeps the rows of a PostgreSQL RETURNING and reports no write count over them', async () => {
        answer((m) => `name\nabsolutePath\n${m} 1\n`);
        const result = await executeQuery(pgCtx, 'mydb', "UPDATE s SET value = 'x' RETURNING name");
        expect(result.columns).toEqual(['name']);
        expect(result.rows).toEqual([['absolutePath']]);
        expect(result.affectedRows).toBeUndefined();
      });

      it('reports no count when psql printed none', async () => {
        // A backslash command leaves :ROW_COUNT unset, so psql echoes it literally.
        answer((m) => `${m} :ROW_COUNT\n`);
        const result = await executeQuery(pgCtx, 'mydb', '\\conninfo');
        expect(result.affectedRows).toBeUndefined();
        expect(result.columns).toEqual([]);
      });
    });

    // A database the engine holds is valid by definition; it is quoted, never
    // placed raw. Only what no engine can hold is refused.
    it('quotes any existing database name and refuses only impossible ones', async () => {
      setupExecSuccess('1\n1');
      await executeQuery(mariaCtx, '2024-we`ird', 'SELECT 1');
      const sqlArg = (mockExecFn.mock.calls[0][3] as string[]).find((a) => a.startsWith('USE ')) ?? '';
      expect(sqlArg.split('\n;\n')[0]).toBe('USE `2024-we``ird`; SELECT 1');
      await expect(executeQuery(mariaCtx, '', 'SELECT 1')).rejects.toThrow('Invalid database name');
      await expect(executeQuery(mariaCtx, 'a\0b', 'SELECT 1')).rejects.toThrow('Invalid database name');
      await expect(executeQuery(mariaCtx, 'x'.repeat(65), 'SELECT 1')).rejects.toThrow('Invalid database name');
    });
  });

  // ─── Table Listing Tests ────────────────────────────────────────────────

  describe('listTables', () => {
    it('should list mysql tables from a database', async () => {
      setupExecSuccess('users\nposts\ncomments');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const tables = await listTables(ctx, 'mydb');
      expect(tables).toEqual(['users', 'posts', 'comments']);
    });

    // SHOW TABLES rows are data cells, which --batch escapes. Without undoing
    // that, `back\slash` is listed as `back\\slash` and can never be opened.
    it('returns mysql table names exactly as the engine holds them', async () => {
      setupExecSuccess('1-StudentsTb\nback\\\\slash\ntab\\tx');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      expect(await listTables(ctx, 'school')).toEqual(['1-StudentsTb', 'back\\slash', 'tab\tx']);
    });

    it('returns table names with sizes exactly as the engine holds them', async () => {
      // Cells are tab-separated; a tab INSIDE a name arrives escaped as `\t`.
      setupExecSuccess('1-StudentsTb\t278528\t1000\nback\\\\slash\t16384\t2\ntab\\tx\t16384\t1');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      expect(await listTablesWithSize(ctx, 'school')).toEqual([
        { name: '1-StudentsTb', sizeBytes: 278528, rowCount: 1000 },
        { name: 'back\\slash', sizeBytes: 16384, rowCount: 2 },
        { name: 'tab\tx', sizeBytes: 16384, rowCount: 1 },
      ]);
    });

    it('quotes mongodb collection names and sort keys as JS string literals', async () => {
      setupExecSuccess('[]');
      const ctx = {
        kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'mongodb',
        engine: 'mongodb' as const, rootPassword: 'pw', rootUsername: 'root',
      };

      await browseTable(ctx, 'school', '1-students"x', { orderBy: 'a"b', orderDir: 'desc' });

      const script = (mockExecFn.mock.calls[0][3] as string[]).find((a) => a.includes('getCollection'));
      expect(script).toContain('getCollection("1-students\\"x")');
      expect(script).toContain('.sort({"a\\"b":-1})');
    });

    it('should list postgresql tables from a database', async () => {
      setupExecSuccess('tablename\nusers\nposts\ncomments');

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
      };

      const tables = await listTables(ctx, 'mydb');
      expect(tables).toEqual(['users', 'posts', 'comments']);
    });

    it('should return empty array when no tables exist', async () => {
      setupExecSuccess('');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const tables = await listTables(ctx, 'empty_db');
      expect(tables).toEqual([]);
    });

    it('should reject invalid database names', async () => {
      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      setupExecSuccess('t1');
      await listTables(ctx, '2024-school');
      expect((mockExecFn.mock.calls[0][3] as string[])).toContain('SHOW TABLES FROM `2024-school`');
      await expect(listTables(ctx, '')).rejects.toThrow('Invalid database name');
    });

    it('reports a database that is gone as 404 DATABASE_NOT_FOUND', async () => {
      setupExecFailure("ERROR 1049 (42000): Unknown database 'gone'");
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await expect(listTables(ctx, 'gone')).rejects.toMatchObject({
        code: 'DATABASE_NOT_FOUND', status: 404,
        details: { operatorError: expect.objectContaining({ title: 'Database not found' }) },
      });
    });

    it('reads table sizes through DATABASE(), with no schema-name literal', async () => {
      setupExecSuccess('t1\t16384\t3');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await listTablesWithSize(ctx, "it's");
      const sql = (mockExecFn.mock.calls[0][3] as string[]).find((a) => a.includes('information_schema'));
      expect(sql).toContain("USE `it's`; SELECT TABLE_NAME");
      expect(sql).toContain('WHERE TABLE_SCHEMA = DATABASE()');
    });

    it('passes a postgresql database name as a quoted connection string', async () => {
      setupExecSuccess('tablename\nt1');
      const ctx = {
        kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'postgresql',
        engine: 'postgresql' as const, rootPassword: '',
      };

      await listTables(ctx, 'host=elsewhere');
      const args = (mockExecFn.mock.calls[0][3] as string[]);
      expect(args[args.indexOf('-d') + 1]).toBe("dbname='host=elsewhere'");
    });
  });

  // ─── Table Structure Tests ──────────────────────────────────────────────

  describe('describeTable', () => {
    it('should describe mysql table structure', async () => {
      // DESCRIBE output: Field, Type, Null, Key, Default, Extra
      setupExecSuccess(
        'Field\tType\tNull\tKey\tDefault\tExtra\n' +
        'id\tint(11)\tNO\tPRI\tNULL\tauto_increment\n' +
        'name\tvarchar(255)\tYES\t\tNULL\t\n' +
        'email\tvarchar(255)\tNO\tUNI\tNULL\t',
      );

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const columns = await describeTable(ctx, 'mydb', 'users');

      expect(columns).toEqual([
        { name: 'id', type: 'int(11)', nullable: false, defaultValue: null, key: 'PRI' },
        { name: 'name', type: 'varchar(255)', nullable: true, defaultValue: null, key: '' },
        { name: 'email', type: 'varchar(255)', nullable: false, defaultValue: null, key: 'UNI' },
      ]);
    });

    it('should describe postgresql table structure', async () => {
      setupExecSuccess(
        'column_name,data_type,is_nullable,column_default,key_type\n' +
        'id,integer,NO,,PRIMARY KEY\n' +
        'name,character varying,YES,,\n' +
        'email,character varying,NO,,UNIQUE',
      );

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
      };

      const columns = await describeTable(ctx, 'mydb', 'users');

      expect(columns).toEqual([
        { name: 'id', type: 'integer', nullable: false, defaultValue: null, key: 'PRI' },
        { name: 'name', type: 'character varying', nullable: true, defaultValue: null, key: '' },
        { name: 'email', type: 'character varying', nullable: false, defaultValue: null, key: 'UNI' },
      ]);
    });

    // An imported schema named its tables `1-StudentsTb`, `2-…`: the old
    // CREATE-time charset check refused them with a 400 that the panel showed
    // as an empty table. Any name the engine holds must be describable.
    it('describes tables whose names start with a digit or contain a hyphen', async () => {
      setupExecSuccess('Field\tType\tNull\tKey\tDefault\tExtra\nSTUDENTID\tint(11)\tNO\tPRI\tNULL\t');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      const columns = await describeTable(ctx, 'mydb', '1-StudentsTb');

      expect(columns.map((c) => c.name)).toEqual(['STUDENTID']);
      const argv: string[] = mockExecFn.mock.calls[0][3];
      expect(argv).toContain('DESCRIBE `mydb`.`1-StudentsTb`');
    });

    it('doubles an embedded backtick and unescapes batch-escaped column names', async () => {
      // --batch prints a backslash inside a data cell as `\\`.
      setupExecSuccess('Field\tType\tNull\tKey\tDefault\tExtra\nc\\\\d\tint(11)\tYES\t\tNULL\t');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      const columns = await describeTable(ctx, 'mydb', 'we`ird');

      expect(columns[0].name).toBe('c\\d');
      expect(mockExecFn.mock.calls[0][3]).toContain('DESCRIBE `mydb`.`we``ird`');
    });

    it('quotes a postgresql table name as a string literal', async () => {
      setupExecSuccess('column_name,data_type,is_nullable,column_default,key_type\n');
      const ctx = {
        kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'postgresql',
        engine: 'postgresql' as const, rootPassword: '',
      };

      await describeTable(ctx, 'mydb', "it's-here");

      const sql = (mockExecFn.mock.calls[0][3] as string[]).find((a) => a.includes('information_schema.columns'));
      expect(sql).toContain("c.table_name = 'it''s-here'");
    });

    it('rejects only names no engine can hold', async () => {
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await expect(describeTable(ctx, 'mydb', '')).rejects.toThrow('Invalid table name');
      await expect(describeTable(ctx, 'mydb', 'a\0b')).rejects.toThrow('Invalid table name');
      await expect(describeTable(ctx, 'mydb', 'x'.repeat(256))).rejects.toThrow('Invalid table name');
      await expect(describeTable(ctx, 'mydb', ['a', 'b'] as unknown as string)).rejects.toThrow('Invalid table name');
      expect(mockExecFn).not.toHaveBeenCalled();
    });

    // A table renamed or dropped since the list loaded is the caller asking for
    // something absent: 404 with a code the panel names, not a 500 "platform fault".
    it('reports a missing table as 404 TABLE_NOT_FOUND with the engine message', async () => {
      setupExecFailure("ERROR 1146 (42S02) at line 1: Table 'mydb.gone' doesn't exist");
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await expect(describeTable(ctx, 'mydb', 'gone')).rejects.toMatchObject({
        code: 'TABLE_NOT_FOUND', status: 404, message: expect.stringContaining("doesn't exist"),
        details: { operatorError: expect.objectContaining({ code: 'TABLE_NOT_FOUND', title: 'Table not found' }) },
      });
    });

    it('keeps any other engine failure a 500 DB_EXEC_ERROR with a titled envelope', async () => {
      setupExecFailure('ERROR 1045 (28000): Access denied for user \'root\'@\'localhost\'');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await expect(describeTable(ctx, 'mydb', 'users')).rejects.toMatchObject({
        code: 'DB_EXEC_ERROR', status: 500,
        details: { operatorError: expect.objectContaining({ title: 'The database returned an error' }) },
      });
    });
  });

  // ─── Table Data Browsing Tests ──────────────────────────────────────────

  describe('browseTable', () => {
    it('should browse mysql table with default options', async () => {
      setupExecSuccess('id\tname\n1\tAlice\n2\tBob');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const result = await browseTable(ctx, 'mydb', 'users');

      expect(result.columns).toEqual(['id', 'name']);
      expect(result.rows).toEqual([['1', 'Alice'], ['2', 'Bob']]);
      expect(result.rowCount).toBe(2);
    });

    it('should browse postgresql table with ordering', async () => {
      setupExecSuccess('id,name\n2,Bob\n1,Alice');

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
      };

      const result = await browseTable(ctx, 'mydb', 'users', {
        orderBy: 'id',
        orderDir: 'desc',
        limit: 10,
        offset: 0,
      });

      expect(result.columns).toEqual(['id', 'name']);
      expect(result.rowCount).toBe(2);
    });

    it('should clamp limit to max 1000', async () => {
      setupExecSuccess('id\n1');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      await browseTable(ctx, 'mydb', 'users', { limit: 9999 });

      // The SQL in the exec call should use 1000 as the limit
      const execCall = mockExecFn.mock.calls[0];
      const sqlArg = execCall[3].find((arg: string) => arg.includes('LIMIT'));
      expect(sqlArg).toContain('LIMIT 1000');
    });

    it('browses a hyphenated table and quotes the sort column', async () => {
      setupExecSuccess('CITYID\tCITY\n1\tNorthfield');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      const result = await browseTable(ctx, 'school', '1-StudentsTb', { orderBy: 'first name', orderDir: 'desc' });

      expect(result.rows).toEqual([['1', 'Northfield']]);
      const sqlArg = (mockExecFn.mock.calls[0][3] as string[]).find((a) => a.includes('LIMIT')) ?? '';
      const [statement, rowCount] = sqlArg.split('\n;\n');
      expect(statement).toBe('USE `school`; SELECT * FROM `1-StudentsTb` ORDER BY `first name` DESC LIMIT 50 OFFSET 0');
      expect(rowCount).toMatch(/^SELECT ROW_COUNT\(\) AS `insula_affected_[0-9a-f]{16}`$/);
    });

    it('quotes postgresql names with doubled double quotes', async () => {
      setupExecSuccess('id\n1');
      const ctx = {
        kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'postgresql',
        engine: 'postgresql' as const, rootPassword: '',
      };

      await browseTable(ctx, 'mydb', 'a"b', { orderBy: 'c"d' });

      const sqlArg = (mockExecFn.mock.calls[0][3] as string[]).find((a) => a.includes('LIMIT'));
      expect(sqlArg).toBe('SELECT * FROM "a""b" ORDER BY "c""d" ASC LIMIT 50 OFFSET 0');
    });

    // The query tab renders engine errors inline; browsing has no such surface,
    // so an inline error used to arrive as HTTP 200 and render as an empty table.
    it('turns an engine failure into an error response instead of an empty 200 result', async () => {
      setupExecFailure("ERROR 1146 (42S02) at line 1: Table 'school.old_courses' doesn't exist");
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await expect(browseTable(ctx, 'school', 'old_courses')).rejects.toMatchObject({
        code: 'TABLE_NOT_FOUND', status: 404, message: expect.stringContaining("doesn't exist"),
      });
    });

    it('reports sorting by a column that is gone as 404 COLUMN_NOT_FOUND', async () => {
      setupExecFailure("ERROR 1054 (42S22) at line 1: Unknown column 'gone' in 'ORDER BY'");
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await expect(browseTable(ctx, 'school', 'CityTb', { orderBy: 'gone' })).rejects.toMatchObject({
        code: 'COLUMN_NOT_FOUND', status: 404,
      });
    });

    // --batch escapes data cells; the grid (and a row edit built from it) must
    // see the stored value, and a row whose only cell is '' is still a row.
    it('returns cell values as stored, keeping empty single-cell rows', async () => {
      setupExecSuccess('path\nC:\\\\new\\tdir\n\nline\\nbreak\n');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      const result = await browseTable(ctx, 'school', 'paths');

      expect(result.columns).toEqual(['path']);
      expect(result.rows).toEqual([['C:\\new\tdir'], [''], ['line\nbreak']]);
      expect(result.rowCount).toBe(3);
    });

    it('rejects a sort column no engine can hold', async () => {
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await expect(browseTable(ctx, 'mydb', 'users', { orderBy: 'a\0b' })).rejects.toThrow('Invalid column name');
      expect(mockExecFn).not.toHaveBeenCalled();
    });
  });

  // ─── Row Count Tests ────────────────────────────────────────────────────

  describe('countRows', () => {
    it('should count rows in a mysql table', async () => {
      // The count goes through the console path: a header row, then the rows.
      setupExecSuccess('COUNT(*)\n42');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const count = await countRows(ctx, 'mydb', 'users');
      expect(count).toBe(42);
    });

    it('should count rows in a postgresql table', async () => {
      setupExecSuccess('count\n99');

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
      };

      const count = await countRows(ctx, 'mydb', 'users');
      expect(count).toBe(99);
    });

    it('should return 0 for empty table', async () => {
      setupExecSuccess('COUNT(*)\n0');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const count = await countRows(ctx, 'mydb', 'empty_table');
      expect(count).toBe(0);
    });

    it('counts rows of a hyphenated table', async () => {
      setupExecSuccess('COUNT(*)\n1000');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      expect(await countRows(ctx, 'school', '1-StudentsTb')).toBe(1000);
      const argv = mockExecFn.mock.calls[0][3] as string[];
      expect(argv[argv.indexOf('-e') + 1]).toContain('USE `school`; SELECT COUNT(*) FROM `1-StudentsTb`');
    });

    it('reports a missing table as 404 TABLE_NOT_FOUND', async () => {
      setupExecFailure("ERROR 1146 (42S02) at line 1: Table 'mydb.gone' doesn't exist");
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await expect(countRows(ctx, 'mydb', 'gone')).rejects.toMatchObject({ code: 'TABLE_NOT_FOUND', status: 404 });
    });

    it('reports a missing postgresql relation as 404 TABLE_NOT_FOUND', async () => {
      setupExecFailure('ERROR:  relation "gone" does not exist\nLINE 1: SELECT COUNT(*) FROM "gone"');
      const ctx = {
        kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'postgresql',
        engine: 'postgresql' as const, rootPassword: '',
      };

      await expect(countRows(ctx, 'mydb', 'gone')).rejects.toMatchObject({ code: 'TABLE_NOT_FOUND', status: 404 });
    });

    it('rejects an empty table name', async () => {
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };

      await expect(countRows(ctx, 'mydb', '')).rejects.toThrow('Invalid table name');
    });
  });

  // ─── Export Database Tests ──────────────────────────────────────────────

  describe('exportDatabase', () => {
    it('should export a mysql database dump', async () => {
      const dumpContent = '-- MariaDB dump\nCREATE TABLE users (id INT);\nINSERT INTO users VALUES (1);';
      setupExecSuccess(dumpContent);

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const dump = await exportDatabase(ctx, 'mydb');
      expect(dump).toContain('CREATE TABLE');
      expect(dump).toContain('INSERT INTO');
    });

    it('should export a postgresql database dump', async () => {
      const dumpContent = '-- PostgreSQL database dump\nCREATE TABLE users (id integer);';
      setupExecSuccess(dumpContent);

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
      };

      const dump = await exportDatabase(ctx, 'mydb');
      expect(dump).toContain('CREATE TABLE');
    });

    it('should reject invalid database names for export', async () => {
      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      // `--` ends the options, so a database named `-x` cannot read as one.
      setupExecSuccess('-- dump');
      await exportDatabase(ctx, '-weird');
      expect((mockExecFn.mock.calls[0][3] as string[]).slice(-2)).toEqual(['--', '-weird']);
      await expect(exportDatabase(ctx, '')).rejects.toThrow('Invalid database name');
    });

    it('exports a postgresql database through a quoted connection string', async () => {
      setupExecSuccess('-- dump');
      const ctx = {
        kubeconfigPath: undefined, namespace: 'ns', podName: 'pod', containerName: 'postgresql',
        engine: 'postgresql' as const, rootPassword: '',
      };

      await exportDatabase(ctx, "it's");
      expect((mockExecFn.mock.calls[0][3] as string[])).toContain("--dbname=dbname='it\\'s'");
    });
  });

  // ─── Import SQL Tests ──────────────────────────────────────────────────

  // ─── Database names the engine holds (`2024-school`, `-weird`, `x=y`) ────

  describe('odd database names on command lines', () => {
    const shCommand = (call: number): string => (mockExecFn.mock.calls[call][3] as string[])[2];

    // The backup predump writes through this path: a name that failed the old
    // regex left that database with no logical dump at all.
    it('dumps a MariaDB database whose name starts with a digit or a hyphen', async () => {
      setupExecSuccess('123');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw', rootUsername: 'root',
      };

      await exportDatabaseToPvc(ctx, '-2024-school', 'predump-x.sql', 'databases/m', { moveToExports: false });

      expect(shCommand(0)).toContain("--triggers -- '-2024-school' > '/var/lib/mysql/predump-x.sql'");
    });

    it('dumps a PostgreSQL database through a quoted connection string', async () => {
      setupExecSuccess('123');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'postgresql',
        engine: 'postgresql' as const, rootPassword: '', rootUsername: 'postgres',
      };

      await exportDatabaseToPvc(ctx, 'host=elsewhere', 'predump-x.sql', 'databases/p', { moveToExports: false });

      // The superuser is the one the image was initialised with (POSTGRES_USER).
      expect(shCommand(0)).toContain(`pg_dump -U "\${POSTGRES_USER:-postgres}" '--dbname=dbname='\\''host=elsewhere'\\'''`);
    });

    it('dumps a MongoDB database with --db=, so a leading hyphen is not an option', async () => {
      setupExecSuccess('123');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mongodb',
        engine: 'mongodb' as const, rootPassword: 'pw', rootUsername: 'root',
      };

      await exportDatabaseToPvc(ctx, '-weird', 'predump-x.archive.gz', 'databases/g', { moveToExports: false });

      expect(shCommand(0)).toContain("mongodump '--db=-weird'");
    });

    it('drops an existing database whatever its name, quoted per engine', async () => {
      setupExecSuccess('');
      const maria = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mariadb',
        engine: 'mariadb' as const, rootPassword: 'pw',
      };
      await dropDatabase(maria, '2024-we`ird');
      expect(mockExecFn.mock.calls[0][3]).toContain('DROP DATABASE IF EXISTS `2024-we``ird`');

      const pg = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'postgresql',
        engine: 'postgresql' as const, rootPassword: '',
      };
      await dropDatabase(pg, '2024-"x"');
      expect(mockExecFn.mock.calls[1][3]).toContain('DROP DATABASE IF EXISTS "2024-""x"""');
    });

    // A newline in a name used to end the mongosh string literal.
    it('embeds a MongoDB database name as a valid JS string, control characters included', async () => {
      setupExecSuccess('t1');
      const ctx = {
        kubeconfigPath: '/tmp/kc', namespace: 'ns', podName: 'pod', containerName: 'mongodb',
        engine: 'mongodb' as const, rootPassword: 'pw', rootUsername: 'root',
      };

      await listTables(ctx, 'line\nbreak"q');

      const script = (mockExecFn.mock.calls[0][3] as string[]).find((a) => a.includes('getSiblingDB'));
      expect(script).toContain('getSiblingDB("line\\nbreak\\"q")');
    });
  });

  describe('importSql', () => {
    it('should import sql into a mysql database', async () => {
      setupExecSuccess('');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const result = await importSql(ctx, 'mydb', 'CREATE TABLE test (id INT);');
      expect(result.success).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should import sql into a postgresql database', async () => {
      setupExecSuccess('');

      const ctx = {
        kubeconfigPath: undefined,
        namespace: 'ns',
        podName: 'pod',
        containerName: 'postgresql',
        engine: 'postgresql' as const,
        rootPassword: '',
      };

      const result = await importSql(ctx, 'mydb', 'CREATE TABLE test (id integer);');
      expect(result.success).toBe(true);
    });

    it('should return error when import has SQL errors for mysql', async () => {
      setupExecSuccess('', 'ERROR 1064 (42000): You have an error in your SQL syntax');

      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const result = await importSql(ctx, 'mydb', 'INVALID SQL');
      expect(result.success).toBe(false);
      expect(result.error).toContain('ERROR');
    });

    it('should reject imports exceeding max size', async () => {
      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      const largeSql = 'INSERT INTO test VALUES ' + '(1),'.repeat(14_000_000);

      await expect(importSql(ctx, 'mydb', largeSql)).rejects.toThrow('exceeds maximum size');
    });

    it('should reject invalid database names for import', async () => {
      const ctx = {
        kubeconfigPath: '/tmp/kc',
        namespace: 'ns',
        podName: 'pod',
        containerName: 'mariadb',
        engine: 'mariadb' as const,
        rootPassword: 'pw',
      };

      setupExecSuccess('');
      await importSql(ctx, '-weird', 'SELECT 1');
      expect((mockExecFn.mock.calls[0][3] as string[])).toContain('--database=-weird');
      await expect(importSql(ctx, '', 'SELECT 1')).rejects.toThrow('Invalid database name');
    });
  });
});
