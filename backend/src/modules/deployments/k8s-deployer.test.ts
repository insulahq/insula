import { describe, it, expect, vi, beforeEach } from 'vitest';
import { deployCatalogEntry, buildFirewallAnnotations, volumeKey, LOCAL_PATH_SEGMENT_RE } from './k8s-deployer.js';
import type { DeployCatalogEntryInput, DeployComponentInput } from './k8s-deployer.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';

/**
 * Legacy `type: statefulset` manifest values route through the Deployment
 * code path with a deprecation warning. These tests pin both shapes down
 * so a future refactor can't silently re-introduce a real StatefulSet
 * path without failing the build.
 */

function makeK8sMock() {
  const notFound = Object.assign(new Error('HTTP-Code: 404'), { statusCode: 404 });
  const calls = {
    createDeployment: vi.fn().mockResolvedValue({}),
    readDeployment: vi.fn().mockRejectedValue(notFound),
    createStatefulSet: vi.fn().mockResolvedValue({}),
    createService: vi.fn().mockResolvedValue({}),
    readService: vi.fn().mockRejectedValue(notFound),
    createCronJob: vi.fn().mockResolvedValue({}),
    readCronJob: vi.fn().mockRejectedValue(notFound),
    createJob: vi.fn().mockResolvedValue({}),
    readJob: vi.fn().mockRejectedValue(notFound),
  };
  const k8s = {
    apps: {
      createNamespacedDeployment: calls.createDeployment,
      replaceNamespacedDeployment: vi.fn().mockResolvedValue({}),
      readNamespacedDeployment: calls.readDeployment,
      createNamespacedStatefulSet: calls.createStatefulSet,
    },
    core: {
      createNamespacedService: calls.createService,
      replaceNamespacedService: vi.fn().mockResolvedValue({}),
      readNamespacedService: calls.readService,
      deleteNamespacedService: vi.fn().mockResolvedValue({}),
    },
    batch: {
      createNamespacedCronJob: calls.createCronJob,
      replaceNamespacedCronJob: vi.fn().mockResolvedValue({}),
      readNamespacedCronJob: calls.readCronJob,
      createNamespacedJob: calls.createJob,
      readNamespacedJob: calls.readJob,
    },
    networking: {
      createNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
      replaceNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
    },
  } as unknown as K8sClients;
  return { k8s, calls };
}

function baseInput(overrides: Partial<DeployCatalogEntryInput> = {}): DeployCatalogEntryInput {
  return {
    diskLimits: { appMb: 2048, databaseMb: 8192 },
    cpuScheduling: 'legacy',
    deploymentName: 'my-wp',
    namespace: 'tenant-test-abcd',
    storagePath: 'applications/wordpress/my-wp',
    components: [],
    volumes: [],
    replicaCount: 1,
    cpuRequest: '250m',
    memoryRequest: '256Mi',
    ...overrides,
  };
}

function makeComponent(type: DeployComponentInput['type'], overrides: Partial<DeployComponentInput> = {}): DeployComponentInput {
  return {
    name: 'c',
    type,
    image: 'img:1',
    ports: [],
    ...overrides,
  } as DeployComponentInput;
}

describe('deployCatalogEntry: per-component volume scoping', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('WordPress-shaped install (flat local_path): wordpress only mounts content, mariadb only database, redis nothing, wp-cron gets content', async () => {
    const { k8s, calls } = makeK8sMock();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await deployCatalogEntry(k8s, baseInput({
      components: [
        makeComponent('deployment', { name: 'wordpress', image: 'wordpress:6.9', ports: [{ port: 80, protocol: 'TCP' }], volumes: ['content'] } as Partial<DeployComponentInput>),
        makeComponent('deployment', { name: 'mariadb',   image: 'mariadb:11.8',  ports: [{ port: 3306, protocol: 'TCP' }], volumes: ['database'] } as Partial<DeployComponentInput>),
        makeComponent('deployment', { name: 'redis',     image: 'redis:8',       ports: [{ port: 6379, protocol: 'TCP' }], volumes: [] } as Partial<DeployComponentInput>),
        makeComponent('cronjob',    { name: 'wp-cron',   image: 'wordpress:6.9', schedule: '*/15 * * * *', volumes: ['content'] } as Partial<DeployComponentInput>),
      ],
      volumes: [
        { container_path: '/var/www/html/wp-content', local_path: 'content' },
        { container_path: '/var/lib/mysql',            local_path: 'database' },
      ],
      storagePath: 'applications/wordpress/my-wp',
    }));
    warnSpy.mockRestore();

    expect(calls.createDeployment).toHaveBeenCalledTimes(3);
    expect(calls.createCronJob).toHaveBeenCalledTimes(1);

    const wpBody = calls.createDeployment.mock.calls.find((c: [{ body: { metadata: { name: string } } }]) => c[0].body.metadata.name === 'my-wp-wordpress')![0].body;
    const mariadbBody = calls.createDeployment.mock.calls.find((c: [{ body: { metadata: { name: string } } }]) => c[0].body.metadata.name === 'my-wp-mariadb')![0].body;
    const redisBody = calls.createDeployment.mock.calls.find((c: [{ body: { metadata: { name: string } } }]) => c[0].body.metadata.name === 'my-wp-redis')![0].body;
    const cronBody = calls.createCronJob.mock.calls[0][0].body;

    // wordpress: only content (subPath = storagePath/content)
    const wpMounts = wpBody.spec.template.spec.containers[0].volumeMounts;
    expect(wpMounts).toHaveLength(1);
    expect(wpMounts[0]).toMatchObject({ mountPath: '/var/www/html/wp-content', subPath: 'applications/wordpress/my-wp/content' });

    // mariadb: only database
    const mdbMounts = mariadbBody.spec.template.spec.containers[0].volumeMounts;
    expect(mdbMounts).toHaveLength(1);
    expect(mdbMounts[0]).toMatchObject({ mountPath: '/var/lib/mysql', subPath: 'applications/wordpress/my-wp/database' });

    // redis: nothing — no volumeMounts, no podVolumes, no init-dirs
    expect(redisBody.spec.template.spec.containers[0].volumeMounts).toBeUndefined();
    expect(redisBody.spec.template.spec.volumes).toBeUndefined();
    expect(redisBody.spec.template.spec.initContainers).toBeUndefined();

    // wp-cron: content mount inside jobTemplate
    const cronPodSpec = cronBody.spec.jobTemplate.spec.template.spec;
    const cronMounts = cronPodSpec.containers[0].volumeMounts;
    expect(cronMounts).toHaveLength(1);
    expect(cronMounts[0]).toMatchObject({ mountPath: '/var/www/html/wp-content', subPath: 'applications/wordpress/my-wp/content' });
    expect(cronPodSpec.volumes).toBeDefined();
    expect(cronPodSpec.initContainers).toBeDefined();
  });

  it('component without `volumes` key falls back to share-all (legacy behavior)', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [
        // `volumes` unset deliberately.
        makeComponent('deployment', { name: 'app', image: 'app:1', ports: [{ port: 80, protocol: 'TCP' }] }),
      ],
      volumes: [
        { container_path: '/app/a', local_path: 'data' },
        { container_path: '/app/b', local_path: 'config' },
      ],
      storagePath: 'x/inst',
    }));
    const body = calls.createDeployment.mock.calls[0][0].body;
    const mounts = body.spec.template.spec.containers[0].volumeMounts;
    expect(mounts.map((m: { subPath: string }) => m.subPath).sort()).toEqual(['x/inst/config', 'x/inst/data']);
  });

  it('Job component mounts its declared volumes', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [
        makeComponent('job', { name: 'migrate', image: 'mig:1', volumes: ['data'] } as Partial<DeployComponentInput>),
      ],
      volumes: [{ container_path: '/work', local_path: 'data' }],
      storagePath: 'app/inst',
    }));
    const body = calls.createJob.mock.calls[0][0].body;
    const podSpec = body.spec.template.spec;
    expect(podSpec.containers[0].volumeMounts).toEqual([{ name: 'tenant-storage', mountPath: '/work', subPath: 'app/inst/data' }]);
    expect(podSpec.initContainers).toHaveLength(1);
    expect(podSpec.volumes).toBeDefined();
  });
});

describe('deployCatalogEntry: env var filtering + templating', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  function envOf(body: { spec: { template: { spec: { containers: Array<{ env?: Array<{ name: string; value: string }> }> } } } }): Record<string, string> {
    const env = body.spec.template.spec.containers[0].env ?? [];
    return Object.fromEntries(env.map(e => [e.name, e.value]));
  }

  it('{{SERVICE:<component>}} resolves to the sibling service name', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      deploymentName: 'my-wp',
      components: [
        makeComponent('deployment', { name: 'wordpress', image: 'wp:1', ports: [{ port: 80, protocol: 'TCP' }] }),
        makeComponent('deployment', { name: 'mariadb',   image: 'mariadb:11.8', ports: [{ port: 3306, protocol: 'TCP' }] }),
      ],
      envVars: { fixed: { WORDPRESS_DB_HOST: '{{SERVICE:mariadb}}' } },
    }));
    const wpBody = calls.createDeployment.mock.calls.find((c: [{ body: { metadata: { name: string } } }]) => c[0].body.metadata.name === 'my-wp-wordpress')![0].body;
    expect(envOf(wpBody).WORDPRESS_DB_HOST).toBe('my-wp-mariadb');
  });

  it('{{ENV:<name>}} resolves to another env var value (password aliasing)', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      deploymentName: 'my-wp',
      components: [makeComponent('deployment', { name: 'wordpress', image: 'wp:1', ports: [{ port: 80, protocol: 'TCP' }] })],
      envVars: {
        fixed: { WORDPRESS_DB_PASSWORD: '{{ENV:SHARED_DB_PW}}' },
        // SHARED_DB_PW comes from generated (stored in configuration by service.ts)
      },
      configuration: { SHARED_DB_PW: 'letmein-generated' },
      configurableEnvKeys: ['SHARED_DB_PW'],
    }));
    const body = calls.createDeployment.mock.calls[0][0].body;
    const env = envOf(body);
    expect(env.WORDPRESS_DB_PASSWORD).toBe('letmein-generated');
  });

  it('unrecognized configuration keys are not leaked into container env', async () => {
    // The preexisting bug: wordpress.siteTitle etc. landed in pod env.
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', { name: 'wordpress', image: 'wp:1', ports: [{ port: 80, protocol: 'TCP' }] })],
      envVars: { fixed: { WORDPRESS_DB_NAME: 'wordpress' } },
      configuration: {
        'wordpress.siteTitle': 'My Blog',                 // meta param — NOT an env var
        'WORDPRESS_TABLE_PREFIX': 'wp_',                   // declared configurable — IS an env var
        'MARIADB_ROOT_PASSWORD': 'autogen-xyz',            // declared generated — IS an env var
      },
      configurableEnvKeys: ['WORDPRESS_TABLE_PREFIX', 'MARIADB_ROOT_PASSWORD'],
    }));
    const body = calls.createDeployment.mock.calls[0][0].body;
    const env = envOf(body);
    expect(env).toHaveProperty('WORDPRESS_DB_NAME', 'wordpress');
    expect(env).toHaveProperty('WORDPRESS_TABLE_PREFIX', 'wp_');
    expect(env).toHaveProperty('MARIADB_ROOT_PASSWORD', 'autogen-xyz');
    expect(env).not.toHaveProperty('wordpress.siteTitle');
  });

  it('a key declared BOTH fixed and configurable takes the tenant value', async () => {
    // The Official apache-php entry ships exactly this shape:
    //   fixed:        { APACHE_DOCUMENT_ROOT: "/var/www/html", PHP_OPCACHE_ENABLE: "1" }
    //   configurable: [ "APACHE_DOCUMENT_ROOT", "PHP_OPCACHE_ENABLE", ... ]
    // The panel reads the same `configurable` list, so it offered the document
    // root as editable. The old unconditional "fixed wins" then dropped the
    // saved value on every redeploy — the pod came back on the manifest default
    // and the setting looked broken rather than ignored.
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', { name: 'web', image: 'php:1', ports: [{ port: 80, protocol: 'TCP' }] })],
      envVars: { fixed: { APACHE_DOCUMENT_ROOT: '/var/www/html', SSL_MODE: 'off' } },
      configuration: { APACHE_DOCUMENT_ROOT: '/var/www/html/public', SSL_MODE: 'on' },
      configurableEnvKeys: ['APACHE_DOCUMENT_ROOT'],
    }));
    const env = envOf(calls.createDeployment.mock.calls[0][0].body);
    expect(env.APACHE_DOCUMENT_ROOT).toBe('/var/www/html/public');
    // SSL_MODE is fixed and NOT configurable — it stays pinned. A manifest that
    // pins a value without offering it must keep winning.
    expect(env.SSL_MODE).toBe('off');
  });

  it('legacy input (no configurableEnvKeys provided) still accepts configuration keys (backward compat)', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', { name: 'app', image: 'a:1', ports: [{ port: 80, protocol: 'TCP' }] })],
      configuration: { FOO: 'bar', 'some.meta': 'x' },
      // configurableEnvKeys deliberately unset
    }));
    const body = calls.createDeployment.mock.calls[0][0].body;
    const env = envOf(body);
    // Legacy behavior: all stringish config keys pass through.
    expect(env.FOO).toBe('bar');
    expect(env['some.meta']).toBe('x');
  });

  it('unresolved {{SERVICE:x}} for missing component throws', async () => {
    const { k8s } = makeK8sMock();
    await expect(deployCatalogEntry(k8s, baseInput({
      deploymentName: 'my-wp',
      components: [makeComponent('deployment', { name: 'wordpress', image: 'wp:1', ports: [{ port: 80, protocol: 'TCP' }] })],
      envVars: { fixed: { WORDPRESS_DB_HOST: '{{SERVICE:nowhere}}' } },
    }))).rejects.toThrow(/unknown component/i);
  });
});

describe('deployCatalogEntry: component type → k8s resource mapping', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('component type=deployment creates a Deployment (not a StatefulSet)', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', { name: 'wp', image: 'wordpress:6.9', ports: [{ port: 80, protocol: 'TCP' }] })],
    }));
    expect(calls.createDeployment).toHaveBeenCalledTimes(1);
    expect(calls.createStatefulSet).not.toHaveBeenCalled();
  });

  it('legacy type=statefulset still emits a Deployment (backward-compat + deprecation warning)', async () => {
    const { k8s, calls } = makeK8sMock();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('statefulset', { name: 'mariadb', image: 'mariadb:11.8', ports: [{ port: 3306, protocol: 'TCP' }] })],
    }));
    expect(calls.createDeployment).toHaveBeenCalledTimes(1);
    expect(calls.createStatefulSet).not.toHaveBeenCalled();
    // The deprecation log names the offending type so operators can locate
    // the catalog manifest that still needs updating.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/deprecated type 'statefulset'/));
    warnSpy.mockRestore();
  });

  it('type=cronjob creates a CronJob, not a Deployment', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('cronjob', { name: 'wp-cron', image: 'wordpress:6.9', schedule: '*/15 * * * *' })],
    }));
    expect(calls.createCronJob).toHaveBeenCalledTimes(1);
    expect(calls.createDeployment).not.toHaveBeenCalled();
  });

  it('type=job creates a Job (one-shot)', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('job', { name: 'migrate', image: 'mymigrator:1.0' })],
    }));
    expect(calls.createJob).toHaveBeenCalledTimes(1);
    expect(calls.createDeployment).not.toHaveBeenCalled();
  });

  it('per-volume subPath prevents collision (WordPress wp-content vs mysql data, flat local_path)', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [
        makeComponent('deployment', { name: 'wordpress', image: 'wordpress:6.9', ports: [{ port: 80, protocol: 'TCP' }] }),
        makeComponent('deployment', { name: 'mariadb', image: 'mariadb:11.8', ports: [{ port: 3306, protocol: 'TCP' }] }),
      ],
      volumes: [
        { container_path: '/var/www/html/wp-content', local_path: 'content' },
        { container_path: '/var/lib/mysql', local_path: 'database' },
      ],
      storagePath: 'applications/wordpress/my-wp',
    }));

    expect(calls.createDeployment).toHaveBeenCalledTimes(2);
    const firstBody = calls.createDeployment.mock.calls[0][0].body;
    const mounts = firstBody.spec.template.spec.containers[0].volumeMounts;
    // Two mounts, two distinct subPaths — the whole point of the fix.
    expect(mounts).toHaveLength(2);
    const subPaths = mounts.map((m: { subPath: string }) => m.subPath).sort();
    expect(subPaths).toEqual([
      'applications/wordpress/my-wp/content',
      'applications/wordpress/my-wp/database',
    ]);
    // init-dirs mkdir must create both per-volume subPaths.
    const initCmd = firstBody.spec.template.spec.initContainers[0].command[2];
    expect(initCmd).toContain('mkdir -p /data/applications/wordpress/my-wp/content');
    expect(initCmd).toContain('mkdir -p /data/applications/wordpress/my-wp/database');
  });

  it('single-volume app with local_path "." mounts the storagePath subPath', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', { name: 'app', image: 'nginx-php:1', ports: [{ port: 80, protocol: 'TCP' }] })],
      volumes: [{ container_path: '/var/www/html', local_path: '.' }],
      storagePath: 'runtimes/nginx-php/my-site',
    }));
    const body = calls.createDeployment.mock.calls[0][0].body;
    const mount = body.spec.template.spec.containers[0].volumeMounts[0];
    // local_path "." → subPath = storagePath (no extra key suffix). The
    // deployment's data sits under /<type>/<code>/<name>/ predictably, same
    // pattern as multi-volume apps just without the per-volume sub-key.
    expect(mount.subPath).toBe('runtimes/nginx-php/my-site');
    expect(mount.mountPath).toBe('/var/www/html');
    // init-dirs mkdirs the storagePath subdir + chmods 777 so the non-root
    // runtime user (www-data, postgres, etc.) can write on first boot.
    const initCmd = body.spec.template.spec.initContainers[0].command[2];
    expect(initCmd).toBe('mkdir -p /data/runtimes/nginx-php/my-site && chmod 777 /data/runtimes/nginx-php/my-site');
  });

  it('local_path null behaves the same as "." (storagePath subPath)', async () => {
    const { k8s, calls } = makeK8sMock();
    // null local_path is treated identically to "." — both signal "the
    // whole deployment dir, no per-volume sub-key".
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', { name: 'db', image: 'postgresql:16', ports: [{ port: 5432, protocol: 'TCP' }] })],
      volumes: [{ container_path: '/var/lib/postgresql/data', local_path: undefined }],
      storagePath: 'databases/postgresql/mydb',
    }));
    const body = calls.createDeployment.mock.calls[0][0].body;
    const mount = body.spec.template.spec.containers[0].volumeMounts[0];
    expect(mount.subPath).toBe('databases/postgresql/mydb');
  });

  it('invalid multi-segment local_path throws at deploy time (defence-in-depth)', async () => {
    const { k8s } = makeK8sMock();
    await expect(deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', { name: 'app', image: 'app:1', ports: [{ port: 80, protocol: 'TCP' }] })],
      volumes: [{ container_path: '/data', local_path: 'applications/wordpress/content' }],
      storagePath: 'x/inst',
    }))).rejects.toThrow(/invalid local_path/);
  });

  it('multi-component app (WordPress: wp + mariadb + wp-cron) creates the right mix', async () => {
    const { k8s, calls } = makeK8sMock();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await deployCatalogEntry(k8s, baseInput({
      components: [
        makeComponent('deployment', { name: 'wordpress', image: 'wordpress:6.9', ports: [{ port: 80, protocol: 'TCP' }] }),
        makeComponent('statefulset', { name: 'mariadb', image: 'mariadb:11.8', ports: [{ port: 3306, protocol: 'TCP' }] }),
        makeComponent('cronjob', { name: 'wp-cron', image: 'wordpress:6.9', schedule: '*/15 * * * *' }),
      ],
    }));
    // wordpress + mariadb → 2 Deployments (statefulset collapses)
    expect(calls.createDeployment).toHaveBeenCalledTimes(2);
    // wp-cron → 1 CronJob
    expect(calls.createCronJob).toHaveBeenCalledTimes(1);
    // Never a StatefulSet — this is the entire point of the shared-PVC model
    expect(calls.createStatefulSet).not.toHaveBeenCalled();
    // Services get created for components that have ports (wordpress + mariadb)
    expect(calls.createService).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });
});

describe('buildFirewallAnnotations', () => {
  it('returns undefined when no firewall block is provided', () => {
    expect(buildFirewallAnnotations(undefined)).toBeUndefined();
  });

  it('returns undefined when both arrays are empty', () => {
    expect(buildFirewallAnnotations({ tcp: [], udp: [] })).toBeUndefined();
    expect(buildFirewallAnnotations({})).toBeUndefined();
  });

  it('emits both annotations when both lists are populated', () => {
    expect(buildFirewallAnnotations({ tcp: [3478, 5349], udp: [3478, 5349] })).toEqual({
      'platform.io/firewall-tcp-ports': '3478,5349',
      'platform.io/firewall-udp-ports': '3478,5349',
    });
  });

  it('preserves nft-style range strings on UDP', () => {
    expect(buildFirewallAnnotations({ tcp: [3478], udp: ['16384-32768', 5349] })).toEqual({
      'platform.io/firewall-tcp-ports': '3478',
      'platform.io/firewall-udp-ports': '16384-32768,5349',
    });
  });

  it('omits the empty side when only one protocol is requested', () => {
    expect(buildFirewallAnnotations({ udp: [3478] })).toEqual({
      'platform.io/firewall-udp-ports': '3478',
    });
    expect(buildFirewallAnnotations({ tcp: [3478] })).toEqual({
      'platform.io/firewall-tcp-ports': '3478',
    });
  });
});

describe('deployCatalogEntry: firewall annotations on Pod template', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('stamps platform.io/firewall-{tcp,udp}-ports on every component when firewall is set', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      deploymentName: 'turn',
      components: [
        makeComponent('deployment', { name: 'coturn', image: 'coturn:4.9', ports: [{ port: 3478, protocol: 'TCP' }] } as Partial<DeployComponentInput>),
      ],
      firewall: { tcp: [3478, 5349], udp: [3478, 5349, '16384-32768'] },
    }));

    const body = calls.createDeployment.mock.calls[0][0].body;
    expect(body.spec.template.metadata.annotations).toEqual({
      'platform.io/firewall-tcp-ports': '3478,5349',
      'platform.io/firewall-udp-ports': '3478,5349,16384-32768',
    });
    // The Deployment's top-level metadata must NOT carry the firewall
    // annotations — only the Pod template does, because that's what the
    // firewall-reconciler reads.
    expect(body.metadata.annotations).toBeUndefined();
  });

  it('omits the annotations key entirely when no firewall is requested', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', { name: 'wp', image: 'w:1' })],
    }));
    const body = calls.createDeployment.mock.calls[0][0].body;
    expect(body.spec.template.metadata.annotations).toBeUndefined();
  });
});

// ─── Unit tests: volumeKey() ─────────────────────────────────────────────────

describe('volumeKey', () => {
  it('returns null for local_path "." (PVC-root, no subPath)', () => {
    expect(volumeKey({ container_path: '/var/www/html', local_path: '.' })).toBeNull();
  });

  it('returns null when local_path is undefined (treated as PVC-root)', () => {
    expect(volumeKey({ container_path: '/data', local_path: undefined })).toBeNull();
  });

  it('returns null when local_path is null (treated as PVC-root)', () => {
    expect(volumeKey({ container_path: '/data', local_path: null })).toBeNull();
  });

  it('returns the exact segment for a valid single-segment local_path', () => {
    expect(volumeKey({ container_path: '/var/www/html/wp-content', local_path: 'content' })).toBe('content');
    expect(volumeKey({ container_path: '/var/lib/mysql', local_path: 'database' })).toBe('database');
    expect(volumeKey({ container_path: '/data', local_path: 'ml-cache' })).toBe('ml-cache');
    expect(volumeKey({ container_path: '/data', local_path: 'data_v2' })).toBe('data_v2');
  });

  it('throws for multi-segment local_path (old format)', () => {
    expect(() => volumeKey({ container_path: '/data', local_path: 'applications/wordpress/content' }))
      .toThrow(/invalid local_path/);
  });

  it('throws for absolute path', () => {
    expect(() => volumeKey({ container_path: '/data', local_path: '/data' }))
      .toThrow(/invalid local_path/);
  });

  it('throws for ".." (path traversal attempt)', () => {
    expect(() => volumeKey({ container_path: '/data', local_path: '..' }))
      .toThrow(/invalid local_path/);
  });

  it('returns null for empty string (treated as missing/root)', () => {
    // Empty string is falsy, so it's treated the same as undefined — PVC-root mount.
    expect(volumeKey({ container_path: '/data', local_path: '' })).toBeNull();
  });

  it('LOCAL_PATH_SEGMENT_RE accepts valid names', () => {
    expect(LOCAL_PATH_SEGMENT_RE.test('content')).toBe(true);
    expect(LOCAL_PATH_SEGMENT_RE.test('database')).toBe(true);
    expect(LOCAL_PATH_SEGMENT_RE.test('ml-cache')).toBe(true);
    expect(LOCAL_PATH_SEGMENT_RE.test('data_v2')).toBe(true);
    expect(LOCAL_PATH_SEGMENT_RE.test('a')).toBe(true);
  });

  it('LOCAL_PATH_SEGMENT_RE rejects invalid names', () => {
    expect(LOCAL_PATH_SEGMENT_RE.test('')).toBe(false);
    expect(LOCAL_PATH_SEGMENT_RE.test('0data')).toBe(false); // starts with digit
    expect(LOCAL_PATH_SEGMENT_RE.test('Data')).toBe(false);  // uppercase
    expect(LOCAL_PATH_SEGMENT_RE.test('a/b')).toBe(false);   // slash
    expect(LOCAL_PATH_SEGMENT_RE.test('..')).toBe(false);     // dot-dot
    expect(LOCAL_PATH_SEGMENT_RE.test('/data')).toBe(false);  // absolute
  });
});

describe('deployCatalogEntry: asymmetric QoS resource block (ADR-037)', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  function getContainerResources(call: unknown): {
    requests: Record<string, string>;
    limits: Record<string, string>;
  } {
    const body = (call as { body: { spec: { template: { spec: { containers: Array<{ resources: { requests: Record<string, string>; limits: Record<string, string> } }> } } } } }).body;
    return body.spec.template.spec.containers[0].resources;
  }

  it('single-component deploy: requests has CPU+memory, limits has memory only (no CPU limit)', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      cpuRequest: '500m',
      memoryRequest: '512Mi',
      components: [makeComponent('deployment', { name: 'web' })],
    }));
    const resources = getContainerResources(calls.createDeployment.mock.calls[0][0]);
    // R37: plus a node-disk limit and a small explicit disk request.
    expect(resources.requests).toEqual({ cpu: '500m', memory: '512Mi', 'ephemeral-storage': '64Mi' });
    expect(resources.limits).toEqual({ memory: '512Mi', 'ephemeral-storage': '2048Mi' });
    expect(resources.limits).not.toHaveProperty('cpu');
  });

  it('multi-component (no shares declared): budget is split evenly, every container is Burstable', async () => {
    // The Nextcloud failure-mode test: before this fix, every component
    // got the full cpuRequest as requests AND limits, summing to 4× the
    // budget. Now they share evenly.
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      cpuRequest: '1',         // 1000m total
      memoryRequest: '1Gi',    // 1024Mi total
      components: [
        makeComponent('deployment', { name: 'web' }),
        makeComponent('deployment', { name: 'db' }),
        makeComponent('deployment', { name: 'cache' }),
        makeComponent('deployment', { name: 'cron' }),
      ],
    }));
    expect(calls.createDeployment).toHaveBeenCalledTimes(4);
    let sumCpu = 0;
    let sumMem = 0;
    for (const callArgs of calls.createDeployment.mock.calls) {
      const r = getContainerResources(callArgs[0]);
      // Every container: no CPU limit (Burstable for CPU).
      expect(r.limits).not.toHaveProperty('cpu');
      // Memory request == memory limit (Guaranteed for memory).
      expect(r.requests.memory).toBe(r.limits.memory);
      sumCpu += parseInt(r.requests.cpu, 10);
      sumMem += parseInt(r.requests.memory, 10);
    }
    // Sum must equal the deployment-level budget exactly.
    expect(sumCpu).toBe(1000);
    expect(sumMem).toBe(1024);
  });

  it('on CPU shares: an app whose CPU floors exceed the tier value renders, split inside it', async () => {
    // Refused with INSUFFICIENT_RESOURCE_BUDGET before: 150m of reservation-era
    // floors against the Highest tier's 100m, which the tenant cannot raise.
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      cpuScheduling: 'tiered',
      cpuRequest: '100m',
      memoryRequest: '1Gi',
      components: [
        makeComponent('deployment', { name: 'app', resourceShare: { weight: 2, minCpu: '50m', minMemory: '256Mi' } }),
        makeComponent('deployment', { name: 'db', resourceShare: { weight: 1, minCpu: '100m', minMemory: '256Mi' } }),
      ],
    }));
    const rendered = calls.createDeployment.mock.calls.map((c) => getContainerResources(c[0]).requests.cpu);
    expect(rendered).toEqual(['34m', '66m']);
  });

  it('on the reservation model the same app is still refused', async () => {
    const { k8s } = makeK8sMock();
    await expect(deployCatalogEntry(k8s, baseInput({
      cpuScheduling: 'legacy',
      cpuRequest: '100m',
      memoryRequest: '1Gi',
      components: [
        makeComponent('deployment', { name: 'app', resourceShare: { weight: 2, minCpu: '50m', minMemory: '256Mi' } }),
        makeComponent('deployment', { name: 'db', resourceShare: { weight: 1, minCpu: '100m', minMemory: '256Mi' } }),
      ],
    }))).rejects.toThrow(/Raise the deployment's CPU\./);
  });

  it('multi-component (weighted shares): split respects ratios above per-component minimums', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      cpuRequest: '1',
      memoryRequest: '1Gi',
      components: [
        makeComponent('deployment', { name: 'web', resourceShare: { weight: 50 } }),
        makeComponent('deployment', { name: 'db', resourceShare: { weight: 35 } }),
        makeComponent('deployment', { name: 'cache', resourceShare: { weight: 10 } }),
        makeComponent('deployment', { name: 'cron', resourceShare: { weight: 5 } }),
      ],
    }));
    const calls4 = calls.createDeployment.mock.calls;
    // Order of mock calls matches input order.
    const web = getContainerResources(calls4[0][0]);
    const cron = getContainerResources(calls4[3][0]);
    // Web has the largest weight → largest allocation.
    expect(parseInt(web.requests.cpu, 10)).toBeGreaterThan(parseInt(cron.requests.cpu, 10));
    // No container has a CPU limit.
    for (const c of calls4) {
      expect(getContainerResources(c[0]).limits).not.toHaveProperty('cpu');
    }
  });

  it('Job components are excluded from the budget and keep their hard-pinned resources', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      cpuRequest: '1',
      memoryRequest: '1Gi',
      components: [
        makeComponent('deployment', { name: 'web' }),
        // wp-install Job declares a tiny footprint that shouldn't eat the budget.
        makeComponent('job', { name: 'wp-install', resources: { cpu: '50m', memory: '64Mi' } }),
      ],
    }));
    // Deployment got the full budget.
    const webRes = getContainerResources(calls.createDeployment.mock.calls[0][0]);
    expect(webRes.requests.cpu).toBe('1000m');
    expect(webRes.requests.memory).toBe('1024Mi');
    // Job kept its hard-pinned resources verbatim.
    const jobRes = getContainerResources(calls.createJob.mock.calls[0][0]);
    expect(jobRes.requests.cpu).toBe('50m');
    expect(jobRes.requests.memory).toBe('64Mi');
  });

  it('CronJob components also follow the asymmetric QoS shape', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      cpuRequest: '500m',
      memoryRequest: '512Mi',
      components: [makeComponent('cronjob', { name: 'beat', schedule: '*/5 * * * *' })],
    }));
    // Drill into CronJob's nested job template.
    const body = (calls.createCronJob.mock.calls[0][0] as { body: { spec: { jobTemplate: { spec: { template: { spec: { containers: Array<{ resources: { requests: Record<string, string>; limits: Record<string, string> } }> } } } } } } }).body;
    const r = body.spec.jobTemplate.spec.template.spec.containers[0].resources;
    // R37: plus a node-disk limit and a small explicit disk request.
    expect(r.requests).toEqual({ cpu: '500m', memory: '512Mi', 'ephemeral-storage': '64Mi' });
    expect(r.limits).toEqual({ memory: '512Mi', 'ephemeral-storage': '2048Mi' });
    expect(r.limits).not.toHaveProperty('cpu');
  });
});

describe('deployCatalogEntry: component args (server tuning from the manifest)', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  function getContainer(call: unknown): { args?: string[]; command?: string[] } {
    const body = (call as { body: { spec: { template: { spec: { containers: Array<{ args?: string[]; command?: string[] }> } } } } }).body;
    return body.spec.template.spec.containers[0];
  }

  // The mariadb/mysql catalog entries carry their low-footprint tuning as
  // `components[].args`, which replaces the image CMD. Both server images'
  // entrypoints re-prepend the daemon when argv[0] starts with '-', so a bare
  // flag list is the whole contract. If args ever stopped reaching the pod the
  // databases would silently fall back to upstream defaults (~3x the RSS) with
  // nothing failing, so pin it.
  it('component args reach the container spec verbatim', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', {
        name: 'mariadb',
        image: 'mariadb:12.3',
        ports: [{ port: 3306, protocol: 'TCP' }],
        args: ['--key-buffer-size=8M', '--aria-pagecache-buffer-size=16M'],
      })],
    }));
    expect(getContainer(calls.createDeployment.mock.calls[0][0]).args)
      .toEqual(['--key-buffer-size=8M', '--aria-pagecache-buffer-size=16M']);
  });

  it('omits args entirely when the component declares none (image CMD preserved)', async () => {
    const { k8s, calls } = makeK8sMock();
    await deployCatalogEntry(k8s, baseInput({
      components: [makeComponent('deployment', { name: 'web', image: 'nginx:1.29' })],
    }));
    const c = getContainer(calls.createDeployment.mock.calls[0][0]);
    expect(c).not.toHaveProperty('args');
    expect(c).not.toHaveProperty('command');
  });
});
