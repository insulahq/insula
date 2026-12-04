import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole, requireTenantAccess, requireTenantRoleByMethod } from '../../middleware/auth.js';
import { createDeploymentSchema, updateDeploymentSchema, updateDeploymentResourcesSchema } from './schema.js';
import { attachDatabaseDataSchema, triggerUpgradeSchema, batchUpgradeSchema, folderProblem, isUnderDatabaseRoot, deploymentListQuerySchema, deploymentLogsQuerySchema, type DeploymentCredentialsResponse } from '@insula/api-contracts';
import { folderSizes, formatFolderBytes, withPlatformFiles } from './database-folders.js';
import { attachDatabaseData, detachDatabaseData, listDatabaseFolders, refuseDetachedData, releaseOrphanFolders } from './database-data.js';

type AdminAccountStatus = DeploymentCredentialsResponse['adminAccountStatus'];
import * as service from './service.js';
import * as upgradeVersion from './upgrade-version.js';
import { getApplicationUsage, refuseDeleted } from './application-limit.js';
import { success, paginated } from '../../shared/response.js';
import { parsePaginationParams } from '../../shared/pagination.js';
import { ApiError } from '../../shared/errors.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import { reconcileDeploymentStatuses } from './status-reconciler.js';
import { restartDeployment } from './k8s-deployer.js';
import * as dbManager from './db-manager.js';
import { registerRawBodyParser } from '../custom-deployments/raw-body-transport.js';
import { generateSecurePassword } from './service.js';
import { eq, and, ne, inArray, desc, sql, or, ilike } from 'drizzle-orm';
import { catalogEntries, databaseAdminState, deployments, tenants } from '../../db/schema.js';
import { fileManagerRequest } from '../file-manager/service.js';
import { getFileManagerImage } from '../file-manager/image.js';
import { catalogEntryIdsIn, stripPlatformOnlyConfigDeep } from './platform-only-config.js';
import { databaseAdminMode, reconcileDatabaseAdminFor } from './db-admin-reconciler.js';
import { ensureTenantAdmin, setTenantAdminPassword, tenantAdminLogsIn } from './tenant-admin.js';
import { loadTenantAdminAccount, newTenantAdminPassword, saveTenantAdminAccount, tenantAdminReady } from './tenant-admin-store.js';
import { describeTermination, isReplacedPodRecord } from '../../lib/container-termination.js';

export async function deploymentRoutes(app: FastifyInstance): Promise<void> {
  // Phase 6: method-aware role guard — read for all tenant roles,
  // writes only for tenant_admin + staff.
  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requireTenantRoleByMethod());
  app.addHook('onRequest', requireTenantAccess());
  // A deployment's database administrator login is the platform's alone: no
  // response from these routes — and so no panel or agent — carries it
  // (platform-only-config.ts).
  app.addHook('preSerialization', async (_request, _reply, payload) => {
    const ids = [...catalogEntryIdsIn(payload)];
    const types = new Map(ids.length === 0 ? [] : (await app.db.select({ id: catalogEntries.id, type: catalogEntries.type })
      .from(catalogEntries).where(inArray(catalogEntries.id, ids))).map((r) => [r.id, r.type]));
    // Only a standalone database instance's keys are the platform's; one whose
    // entry is unknown is treated as one.
    return stripPlatformOnlyConfigDeep(payload, (owner) => {
      const id = owner.catalogEntryId ?? owner.catalog_entry_id;
      return typeof id !== 'string' || (types.get(id) ?? 'database') === 'database';
    });
  });

  const platformEncryptionKey = (): string | undefined =>
    ((app.config as Record<string, unknown>).PLATFORM_ENCRYPTION_KEY as string | undefined) ?? process.env.PLATFORM_ENCRYPTION_KEY;
  const kubeconfigPathOf = (): string | undefined =>
    (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;

  /**
   * The login tenant-run SQL uses — always in a client that cannot leave SQL
   * (db-manager.ts). A standalone instance: its tenant administrator, once
   * set up — never root; not yet → 409 (and set it up now). An app stack's
   * database: the stack's own root login, the app's, which the tenant holds
   * anyway (platform-only-config.ts leaves it to them).
   */
  const tenantSqlLogin = async (deploymentId: string, ctx: dbManager.DbManagerContext): Promise<dbManager.DbLogin> => {
    if (!(await isStandaloneDatabase(deploymentId))) return { username: ctx.rootUsername, password: ctx.rootPassword };
    const encryptionKey = platformEncryptionKey();
    if (!encryptionKey) throw new ApiError('ENCRYPTION_KEY_MISSING', 'The platform encryption key is not configured', 503);
    const ready = await tenantAdminReady(app.db, deploymentId);
    const account = ready ? await loadTenantAdminAccount(app.db, deploymentId, encryptionKey) : null;
    if (account) return account;
    const status = await adminAccountStatusOf(deploymentId, null);
    if (status === 'lost') {
      throw new ApiError('DATABASE_ACCESS_LOST', 'The platform has lost its administrator login to this database', 409, {},
        'An operator has been notified and can restore it.');
    }
    if (status === 'unavailable') {
      throw new ApiError('SQL_MANAGER_UNAVAILABLE', 'This database has no administrator account the SQL Manager can use', 409);
    }
    const k8s = getK8s();
    if (k8s) void reconcileDatabaseAdminFor({ db: app.db, k8s, kubeconfigPath: kubeconfigPathOf(), encryptionKey }, deploymentId);
    throw new ApiError('ADMIN_ACCOUNT_PENDING', 'The database administrator account is still being set up', 409, {},
      'Try again in a minute — it is created as soon as the database answers.');
  };

  const isStandaloneDatabase = async (deploymentId: string): Promise<boolean> => {
    const [row] = await app.db.select({ type: catalogEntries.type }).from(deployments)
      .innerJoin(catalogEntries, eq(catalogEntries.id, deployments.catalogEntryId))
      .where(eq(deployments.id, deploymentId));
    return row?.type === 'database';
  };

  /** When the console last set an instance's administrator back to its password. */
  const lastSelfHeal = new Map<string, number>();

  /** Roles that see the tenant administrator's password: it reaches every database of the instance. */
  const ADMIN_ACCOUNT_ROLES: ReadonlySet<string> = new Set(['super_admin', 'admin', 'support', 'tenant_admin']);

  /**
   * Whether the instance has (or will have) a tenant administrator, for a
   * caller with `role` (null: the role does not matter). Only a standalone
   * database instance gets one (db-admin-reconciler.ts).
   */
  const adminAccountStatusOf = async (deploymentId: string, role: string | null, ready = false): Promise<AdminAccountStatus> => {
    if (!(await isStandaloneDatabase(deploymentId))) return 'unavailable';
    if (ready) return role === null || ADMIN_ACCOUNT_ROLES.has(role) ? 'ready' : 'restricted';
    const mode = await databaseAdminMode(app.db, deploymentId);
    if (mode === 'locked') return 'lost';
    if (mode === 'open') return 'unavailable';
    return 'pending';
  };
  /** The database refused the login itself (not a privilege), e.g. after the password was changed in SQL. */
  const loginRefused = (error: string, username: string): boolean =>
    /ERROR 1045 \(28000\)/.test(error) && error.includes(`'${username}'@`)
    || /Authentication failed/i.test(error)
    || error.includes(`password authentication failed for user "${username}"`);

  // Lazy-init K8s tenants (null if no kubeconfig available)
  const getK8s = () => {
    try {
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      return createK8sClients(kubeconfigPath);
    } catch {
      return undefined;
    }
  };

  // POST /api/v1/tenants/:tenantId/deployments
  app.post('/tenants/:tenantId/deployments', async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = createDeploymentSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'MISSING_REQUIRED_FIELD',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    const deployment = await service.createDeployment(app.db, tenantId, parsed.data, request.user.sub, getK8s());
    reply.status(201).send(success(deployment));
  });

  // GET /api/v1/tenants/:tenantId/deployments
  app.get('/tenants/:tenantId/deployments', {
    config: { apiQuery: deploymentListQuerySchema },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const query = request.query as Record<string, unknown>;
    const paginationParams = parsePaginationParams(query);
    const includeDeleted = query.include_deleted === 'true' || query.include_deleted === '1';

    const result = await service.listDeployments(app.db, tenantId, { ...paginationParams, includeDeleted });
    return paginated(result.data, result.pagination);
  });

  // GET /api/v1/tenants/:tenantId/applications/usage — the subscription's
  // application limit and how much of it is used (application-limit.ts).
  // The Applications page pill, the deploy buttons and Settings read it.
  app.get('/tenants/:tenantId/applications/usage', async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    return success(await getApplicationUsage(app.db, tenantId));
  });

  // GET /api/v1/tenants/:tenantId/deployments/storage-folders?path=media/library
  //
  // Browses the tenant PVC one level at a time. `path` is relative to the PVC
  // root and defaults to the root, so the folder picker can reach ANY folder
  // rather than only the ones under a catalog entry's `<type>/<code>` prefix.
  //
  // `type` + `code` are still accepted and, when no `path` is given, seed the
  // starting directory — that keeps the old call shape working and lands the
  // picker where a new folder would be created by default.
  app.get('/tenants/:tenantId/deployments/storage-folders', async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const query = request.query as Record<string, unknown>;
    const entryType = String(query.type ?? '');
    const entryCode = String(query.code ?? '');
    const rawPath = query.path === undefined ? undefined : String(query.path);

    let path: string;
    if (rawPath !== undefined) {
      // Strip a TRAILING slash only. Stripping a leading one too would turn
      // `/etc` into `etc` and quietly list a different directory than the
      // caller asked for — `folderProblem` has a clear message for an
      // absolute path ("Folder is relative to your storage root…") and extra
      // mounts already reject it that way, so let it through to be refused
      // rather than silently reinterpreted.
      path = rawPath.replace(/\/+$/g, '');
      // Anything non-empty must satisfy the same rule as a mount folder —
      // this is the guard that stops `..` from walking out of the PVC.
      if (path !== '') {
        const problem = folderProblem(path);
        if (problem) {
          throw new ApiError('INVALID_FIELD_VALUE', problem, 400, { field: 'path' });
        }
      }
    } else if (entryType && entryCode) {
      path = `${entryType}/${entryCode}`;
    } else {
      path = '';
    }

    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    const result = await service.listStorageFolders(app.db, tenantId, path, getK8s(), kubeconfigPath);
    return success(result);
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id
  app.get('/tenants/:tenantId/deployments/:id', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const deployment = await service.getDeploymentWithVolumePaths(app.db, tenantId, id);
    return success(deployment);
  });

  // PATCH /api/v1/tenants/:tenantId/deployments/:id
  app.patch('/tenants/:tenantId/deployments/:id', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const parsed = updateDeploymentSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    const updated = await service.updateDeployment(app.db, tenantId, id, parsed.data, getK8s());

    // Clear any previous error when deployment transitions to running
    if (parsed.data.status === 'running') {
      await service.clearDeploymentError(app.db, id);
    }

    return success(updated);
  });

  // PATCH /api/v1/tenants/:tenantId/deployments/:id/resources
  app.patch('/tenants/:tenantId/deployments/:id/resources', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const parsed = updateDeploymentResourcesSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        `Validation error: ${firstError.message} (${firstError.path.join('.')})`,
        400,
        { field: firstError.path.join('.') },
      );
    }

    const updated = await service.updateDeploymentResources(app.db, tenantId, id, parsed.data, getK8s());
    return success(updated);
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/resource-availability
  app.get('/tenants/:tenantId/deployments/:id/resource-availability', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const availability = await service.getResourceAvailability(app.db, tenantId, id);
    return success(availability);
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/resource-breakdown
  //   ADR-037: returns the per-component CPU/memory allocation that the
  //   allocator produced from the deployment-level cpu_request /
  //   memory_request. Surfaces:
  //     - The total (deployment-level) budget
  //     - Per-component {cpu, memory, weight, pinned}
  //     - Warnings (e.g. no resourceShare declared → even split)
  //     - QoS model labels for tenant-facing badges
  app.get('/tenants/:tenantId/deployments/:id/resource-breakdown', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const breakdown = await service.getResourceBreakdown(app.db, tenantId, id);
    return success(breakdown);
  });

  // ─── Catalog version upgrade ───────────────────────────────────────────────
  // GET /api/v1/tenants/:tenantId/deployments/:id/available-upgrades
  //   Returns { from, direct[], recommendedChain[], lockMode }. Lists every
  //   catalog version that lists the current installedVersion in its
  //   upgradeFrom. For strict apps the recommendedChain walks intermediate
  //   versions toward the newest reachable target.
  app.get('/tenants/:tenantId/deployments/:id/available-upgrades', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    // Pass tenantId so the service enforces tenant isolation — without
    // it, a tenant_admin for tenant A could enumerate upgrades for
    // tenant B's deployments by UUID guessing.
    const upgrades = await upgradeVersion.getAvailableUpgrades(app.db, id, tenantId);
    return success(upgrades);
  });

  // PATCH /api/v1/tenants/:tenantId/deployments/:id/version
  //   body: { target_version: "5.1", force?: true }
  //   Enforces versionLockMode + upgradeFrom chain. 409 on path violation,
  //   404 on unknown version, 500 on K8s deploy failure (deployment row is
  //   marked failed so the UI surfaces lastError).
  app.patch('/tenants/:tenantId/deployments/:id/version', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const parsed = triggerUpgradeSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError('INVALID_FIELD_VALUE', `Validation error: ${firstError.message}`, 400, { field: firstError.path.join('.') });
    }
    // Role-gate the force flag: only admins can override the upgrade-path
    // guard on advisory apps. A tenant_admin attempting force=true gets
    // rejected here — the service layer's JSDoc explicitly delegates this
    // check to the route.
    const userRole = (request.user as { role?: string } | undefined)?.role;
    const isAdmin = userRole === 'super_admin' || userRole === 'admin';
    if (parsed.data.force && !isAdmin) {
      throw new ApiError(
        'FORCE_REQUIRES_ADMIN',
        'force=true requires admin or super_admin role',
        403,
        { role: userRole },
      );
    }
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Cluster tenant unavailable; cannot redeploy', 503);
    const updated = await upgradeVersion.upgradeDeploymentVersion(app.db, tenantId, id, {
      targetVersion: parsed.data.target_version,
      force: parsed.data.force,
    }, k8s);
    return success(updated);
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/rollback-version
  //   Restores previous_version (single-step). Schema migrations are NOT
  //   reversed — the UI shows a warning before calling this.
  app.post('/tenants/:tenantId/deployments/:id/rollback-version', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Cluster tenant unavailable; cannot redeploy', 503);
    const updated = await upgradeVersion.rollbackDeploymentVersion(app.db, tenantId, id, k8s);
    return success(updated);
  });

  // PATCH /api/v1/tenants/:tenantId/deployments/:id/auto-upgrade
  //   body: { enabled: boolean }
  //   Toggles the per-deployment opt-in flag for the upgrade cron.
  //   Strict apps reject the toggle entirely (the cron would skip them
  //   anyway — surface the intent at API time so the UI doesn't show
  //   a misleading "auto-upgrade enabled" badge).
  app.patch('/tenants/:tenantId/deployments/:id/auto-upgrade', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const body = request.body as { enabled?: unknown };
    if (typeof body?.enabled !== 'boolean') {
      throw new ApiError('INVALID_FIELD_VALUE', 'enabled must be a boolean', 400, { field: 'enabled' });
    }
    const updated = await upgradeVersion.setAutoUpgrade(app.db, tenantId, id, body.enabled);
    return success(updated);
  });

  // PATCH /api/v1/tenants/:tenantId/deployments/:id/multihost
  //
  // Turning this on or off changes the pod's mounts and therefore restarts the
  // app once. Every later site change is a graceful reload — the UI says so
  // before the operator clicks.
  app.patch('/tenants/:tenantId/deployments/:id/multihost', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const body = request.body as { enabled?: unknown };
    if (typeof body?.enabled !== 'boolean') {
      throw new ApiError('INVALID_FIELD_VALUE', 'enabled must be a boolean', 400, { field: 'enabled' });
    }
    const k8s = getK8s();
    const updated = await service.setMultihostEnabled(app.db, tenantId, id, body.enabled, k8s);
    return success(updated);
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/credentials
  // Passwords: refused to tenant-audience agents like every route that hands
  // one out (issuesCredential). The database administrator here is the
  // tenant's own account (tenant-admin.ts), never the platform's root.
  app.get('/tenants/:tenantId/deployments/:id/credentials', { config: { issuesCredential: true } }, async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const result = await service.getDeploymentCredentials(app.db, tenantId, id);
    const encryptionKey = platformEncryptionKey();
    const ready = await tenantAdminReady(app.db, id);
    const account = encryptionKey && ready ? await loadTenantAdminAccount(app.db, id, encryptionKey) : null;
    const status = await adminAccountStatusOf(id, request.user?.role ?? '', account !== null);
    if (status === 'pending' && encryptionKey) {
      // Not set up yet (a new instance, or the first look after an upgrade):
      // set it up now rather than at the next ten-minute pass. The panel
      // shows "being set up" and asks again.
      const k8s = getK8s();
      if (k8s) {
        void reconcileDatabaseAdminFor({ db: app.db, k8s, kubeconfigPath: kubeconfigPathOf(), encryptionKey }, id);
      }
    }
    return success({
      ...result,
      adminAccount: account && status === 'ready' ? { username: account.username, password: account.password } : null,
      adminAccountStatus: status,
    });
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/admin-account/password
  // A new password for the tenant's administrator account. Stored first, then
  // set; if the database refuses, the stored one goes back to the old value,
  // so the two never disagree (the reconciler sets the database to the stored
  // password whenever they do).
  app.post('/tenants/:tenantId/deployments/:id/admin-account/password', { config: { issuesCredential: true } }, async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    if (!ADMIN_ACCOUNT_ROLES.has(request.user?.role ?? '')) {
      throw new ApiError('INSUFFICIENT_PERMISSIONS', 'Only a tenant administrator can set a new password for this account', 403);
    }
    const encryptionKey = platformEncryptionKey();
    if (!encryptionKey) throw new ApiError('ENCRYPTION_KEY_MISSING', 'The platform encryption key is not configured', 503);
    const ctx = await buildDbCtx(tenantId, id);
    const current = await loadTenantAdminAccount(app.db, id, encryptionKey);
    if (!current) {
      throw new ApiError('ADMIN_ACCOUNT_PENDING', 'The administrator account is still being set up', 409, {},
        'Try again in a minute — it is created as soon as the database answers.');
    }
    const next = { username: current.username, password: newTenantAdminPassword() };
    await saveTenantAdminAccount(app.db, id, next, encryptionKey, { rotated: true });
    try {
      await setTenantAdminPassword(ctx, next);
    } catch (err) {
      await saveTenantAdminAccount(app.db, id, current, encryptionKey);
      throw err instanceof dbManager.DbExecError ? new ApiError('DB_EXEC_FAILED', err.message, 502) : err;
    }
    return success(next);
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/regenerate-credentials
  // Deprecated: credential regeneration is no longer supported. Credentials are
  // generated once at deployment time and treated as read-only by the platform.
  app.post('/tenants/:tenantId/deployments/:id/regenerate-credentials', async (_request, reply) => {
    reply.status(410).send({
      error: 'FEATURE_REMOVED',
      message: 'Credential regeneration is not supported. Credentials are set at deployment time.',
    });
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/restart
  app.post('/tenants/:tenantId/deployments/:id/restart', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const deployment = await service.getDeploymentById(app.db, tenantId, id);
    refuseDeleted(deployment, 'restart');
    refuseDetachedData(deployment, 'restart');

    const k8s = getK8s();
    if (!k8s) {
      throw new ApiError(
        'K8S_UNAVAILABLE',
        'Kubernetes cluster is not available',
        503,
        {},
        'Check that kubeconfig is configured',
      );
    }

    const components = await service.resolveDeploymentComponents(app.db, deployment);
    const namespace = await service.getTenantNamespace(app.db, tenantId);

    await restartDeployment(k8s, namespace, deployment.name, components);

    // Clear any previous error on successful restart initiation
    if (deployment.lastError) {
      await service.clearDeploymentError(app.db, id);
    }

    return success({ message: 'Rolling restart initiated' });
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/logs?lines=100
  app.get('/tenants/:tenantId/deployments/:id/logs', {
    config: { apiQuery: deploymentLogsQuerySchema },
  }, async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const query = request.query as Record<string, unknown>;
    const tailLines = Math.min(parseInt(String(query.lines ?? '200'), 10) || 200, 1000);

    const deployment = await service.getDeploymentById(app.db, tenantId, id);
    const namespace = await service.getTenantNamespace(app.db, tenantId);
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Kubernetes cluster is not available', 503);

    // Find the pod for this deployment
    const podList = await k8s.core.listNamespacedPod({
      namespace,
      labelSelector: `app=${deployment.name}`,
    });
    const pods = (podList as { items?: readonly { metadata?: { name?: string; deletionTimestamp?: string }; status?: { phase?: string; reason?: string; containerStatuses?: readonly { lastState?: { terminated?: { reason?: string; exitCode?: number } } }[] } }[] }).items ?? [];
    // Prefer the live pod; a dead record (node-reboot corpse, drained pod) has
    // no useful log tail and its exit-137 lastState would be reported to the
    // tenant as an OOM for a workload that is serving right now.
    const livePods = pods.filter(p => !isReplacedPodRecord({
      phase: p.status?.phase,
      reason: p.status?.reason,
      deletionTimestamp: p.metadata?.deletionTimestamp,
    }));
    const runningPod = pods.find(p => p.status?.phase === 'Running') ?? livePods[0] ?? pods[0];

    if (!runningPod?.metadata?.name) {
      throw new ApiError('POD_NOT_FOUND', 'No pod found for this deployment', 404);
    }

    const podName = runningPod.metadata.name;

    // Detect termination reason from container statuses
    let terminationReason: string | null = null;
    for (const cs of runningPod.status?.containerStatuses ?? []) {
      const reason = describeTermination(cs.lastState?.terminated);
      if (reason) {
        terminationReason = reason;
        break;
      }
    }

    // Fetch application logs
    const logResult = await k8s.core.readNamespacedPodLog({
      name: podName,
      namespace,
      tailLines,
    });
    const logText = typeof logResult === 'string' ? logResult : String(logResult);

    type LogLine = { source: string; text: string; timestamp: string; level: string };
    const lines: LogLine[] = [];

    // Parse application log lines with level detection
    for (const raw of logText.split('\n')) {
      if (!raw) continue;
      const upper = raw.toUpperCase();
      let level = 'info';
      if (upper.includes('ERROR') || upper.includes('FATAL')) level = 'error';
      else if (upper.includes('WARN')) level = 'warning';

      // Try to extract a leading timestamp (ISO 8601 or common log formats)
      const tsMatch = raw.match(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s]*)/);
      const timestamp = tsMatch ? tsMatch[1] : new Date().toISOString();

      lines.push({ source: 'APP', text: raw, timestamp, level });
    }

    // Fetch K8s events for this pod
    try {
      const eventList = await k8s.core.listNamespacedEvent({
        namespace,
        fieldSelector: `involvedObject.name=${podName}`,
      });
      for (const evt of eventList.items ?? []) {
        const level = evt.type === 'Warning' ? 'error' : 'info';
        const timestamp = evt.lastTimestamp
          ? new Date(evt.lastTimestamp).toISOString()
          : (evt.eventTime ? String(evt.eventTime) : new Date().toISOString());
        lines.push({
          source: 'K8S',
          text: evt.message ?? evt.reason ?? 'Unknown event',
          timestamp,
          level,
        });
      }
    } catch {
      // Events API may not be available — continue with app logs only
    }

    // Sort by timestamp (oldest first, newest last)
    lines.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    return success({
      podName,
      lines,
      terminationReason,
      tailLines,
    });
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/live-metrics
  app.get('/tenants/:tenantId/deployments/:id/live-metrics', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };

    const deployment = await service.getDeploymentById(app.db, tenantId, id);
    const namespace = await service.getTenantNamespace(app.db, tenantId);
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Kubernetes cluster is not available', 503);

    const { parseResourceValue } = await import('../../shared/resource-parser.js');

    // Get actual usage from Metrics API
    let cpuUsed = 0;
    let memoryUsedMi = 0;
    try {
      const metricsResult = await k8s.custom.listNamespacedCustomObject({
        group: 'metrics.k8s.io',
        version: 'v1beta1',
        namespace,
        plural: 'pods',
      });
      type PodMetric = { metadata?: { labels?: Record<string, string> }; containers?: readonly { usage?: { cpu?: string; memory?: string } }[] };
      const pods = (metricsResult as { items?: readonly PodMetric[] }).items ?? [];
      for (const pod of pods) {
        if (pod.metadata?.labels?.['app'] !== deployment.name) continue;
        for (const c of pod.containers ?? []) {
          if (c.usage?.cpu) cpuUsed += parseResourceValue(c.usage.cpu, 'cpu');
          if (c.usage?.memory) memoryUsedMi += parseResourceValue(c.usage.memory, 'memory') * 1024;
        }
      }
    } catch {
      // Metrics API not available
    }

    // Get per-deployment disk usage via file-manager
    let storageUsedBytes = 0;
    let storageUsedFormatted = '0 B';
    try {
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      // A database instance's folder is in the protected folder, which the
      // file manager itself sees as empty (R48): measured by its platform
      // container instead.
      if (deployment.storagePath && isUnderDatabaseRoot(deployment.storagePath)) {
        const folder = deployment.storagePath;
        const sizes = await withPlatformFiles(k8s, kubeconfigPath, namespace, 'db-folder-size', (run) => folderSizes(run, [folder]));
        storageUsedBytes = sizes.get(folder) ?? 0;
        storageUsedFormatted = formatFolderBytes(storageUsedBytes);
      } else {
        const fmResult = await fileManagerRequest(k8s, kubeconfigPath, namespace, getFileManagerImage(), '/folder-size', {
          query: { path: deployment.storagePath ? `/${deployment.storagePath}` : `/databases/${deployment.name}` },
        });
        if (fmResult.status === 200) {
          const parsed = JSON.parse(fmResult.body) as { sizeBytes?: number; sizeFormatted?: string };
          storageUsedBytes = parsed.sizeBytes ?? 0;
          storageUsedFormatted = parsed.sizeFormatted ?? '0 B';
        }
      }
    } catch (fmErr) {
      app.log.warn({ err: fmErr instanceof Error ? fmErr.message : String(fmErr) }, 'File manager folder-size failed');
    }

    return success({
      cpuUsed: Math.round(cpuUsed * 1000) / 1000,
      cpuRequest: deployment.cpuRequest,
      memoryUsedMi: Math.round(memoryUsedMi),
      memoryRequest: deployment.memoryRequest,
      storageUsedBytes,
      storageUsedFormatted,
    });
  });

  // ─── R48: the protected database folder ─────────────────────────────────
  // GET /api/v1/tenants/:tenantId/database-folders — the standalone
  // instances, where their data is and how big it is, and the folders that
  // belong to none (the file manager's view of the protected folder). A read:
  // it changes nothing.
  app.get('/tenants/:tenantId/database-folders', async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Kubernetes cluster is not available', 503);
    const namespace = await service.getTenantNamespace(app.db, tenantId);
    return success(await listDatabaseFolders({ db: app.db, k8s, kubeconfigPath: kubeconfigPathOf() }, tenantId, namespace));
  });

  // POST /api/v1/tenants/:tenantId/database-folders/release-orphans — move
  // the folders of the protected folder that belong to no instance out to
  // kept-databases/, where the tenant can reach (and delete) them.
  app.post('/tenants/:tenantId/database-folders/release-orphans', async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Kubernetes cluster is not available', 503);
    const namespace = await service.getTenantNamespace(app.db, tenantId);
    return success(await releaseOrphanFolders({ db: app.db, k8s, kubeconfigPath: kubeconfigPathOf() }, tenantId, namespace));
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/detach-data — stop the
  // instance and move its data to kept-databases/ for raw access.
  app.post('/tenants/:tenantId/deployments/:id/detach-data', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Kubernetes cluster is not available', 503);
    const result = await detachDatabaseData({ db: app.db, k8s, kubeconfigPath: kubeconfigPathOf() }, tenantId, id,
      service.databaseInstanceControl(app.db, tenantId, id, k8s));
    return success(result);
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/attach-data — move a
  // folder (default: the detached one) back in and start the instance.
  app.post('/tenants/:tenantId/deployments/:id/attach-data', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const parsed = attachDatabaseDataSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new ApiError('INVALID_FIELD_VALUE', `Validation error: ${parsed.error.issues[0]?.message ?? 'invalid'}`, 400);
    }
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Kubernetes cluster is not available', 503);
    const result = await attachDatabaseData({ db: app.db, k8s, kubeconfigPath: kubeconfigPathOf() }, tenantId, id, parsed.data.path,
      service.databaseInstanceControl(app.db, tenantId, id, k8s));
    // The platform's login was reset on this start; set the tenant
    // administrator up again without waiting for the next pass.
    const encryptionKey = platformEncryptionKey();
    if (encryptionKey) void reconcileDatabaseAdminFor({ db: app.db, k8s, kubeconfigPath: kubeconfigPathOf(), encryptionKey }, id);
    return success(result);
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/restore
  app.post('/tenants/:tenantId/deployments/:id/restore', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const restored = await service.restoreDeployment(app.db, tenantId, id, getK8s());
    return success(restored);
  });

  // ─── Database Management Routes ──────────────────────────────────────────

  async function buildDbCtx(tenantId: string, deploymentId: string) {
    const k8s = getK8s();
    if (!k8s) {
      throw new ApiError(
        'K8S_UNAVAILABLE',
        'Kubernetes cluster is not available',
        503,
        {},
        'Check that kubeconfig is configured',
      );
    }

    const deployment = await service.getDeploymentById(app.db, tenantId, deploymentId);
    const [entry] = await app.db
      .select()
      .from(catalogEntries)
      // catalogEntryId is null on custom deployments (ADR-036).
      // '' here is a safe sentinel: no row matches, the existing
      // !entry branch handles it. PR-2 wires custom routes through
      // a different code path that never reaches this lookup.
      .where(eq(catalogEntries.id, deployment.catalogEntryId ?? ''));

    if (!entry) {
      throw new ApiError('CATALOG_ENTRY_NOT_FOUND', 'Catalog entry not found', 404);
    }

    // Find the database component — either standalone DB or embedded in a multi-component app
    const components = service.parseJsonField<Array<{ name: string; database?: string }>>(entry.components) ?? [];
    const dbComponent = components.find(c => c.database);

    if (!dbComponent?.database) {
      throw new ApiError(
        'NOT_A_DATABASE',
        'This deployment has no manageable database component',
        400,
        { type: entry.type },
      );
    }

    const namespace = await service.getTenantNamespace(app.db, tenantId);
    const config = service.parseJsonField<Record<string, unknown>>(deployment.configuration) ?? {};
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;

    // Pods are labeled `app=<deployment.name>` (same label for every
    // component); the component distinguishes which pod is the DB one.
    // `buildDbContext` uses both labels to find the DB pod.
    const ctx = await dbManager.buildDbContext(
      k8s, kubeconfigPath, namespace, deployment.name, entry,
      config, dbComponent.database as dbManager.Engine, dbComponent.name,
    );
    const deploymentSubPath = deployment.storagePath ?? `databases/${deployment.name}`;
    return { ...ctx, deploymentSubPath };
  }

  // GET /api/v1/tenants/:tenantId/deployments/:id/databases
  app.get('/tenants/:tenantId/deployments/:id/databases', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const ctx = await buildDbCtx(tenantId, id);
    const databases = await dbManager.listDatabases(ctx);
    return success(databases);
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/databases
  app.post('/tenants/:tenantId/deployments/:id/databases', async (request, reply) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const body = (request.body ?? {}) as { name?: string };
    if (!body.name) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'Database name is required', 400, { field: 'name' });
    }

    const ctx = await buildDbCtx(tenantId, id);
    await dbManager.createDatabase(ctx, body.name);
    reply.status(201).send(success({ name: body.name }));
  });

  // DELETE /api/v1/tenants/:tenantId/deployments/:id/databases/:dbName
  app.delete('/tenants/:tenantId/deployments/:id/databases/:dbName', async (request, reply) => {
    const { tenantId, id, dbName } = request.params as { tenantId: string; id: string; dbName: string };
    const ctx = await buildDbCtx(tenantId, id);
    await dbManager.dropDatabase(ctx, dbName);
    reply.status(204).send();
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/db-users
  app.get('/tenants/:tenantId/deployments/:id/db-users', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const ctx = await buildDbCtx(tenantId, id);
    const users = await dbManager.listUsers(ctx);
    return success(users);
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/db-users
  app.post('/tenants/:tenantId/deployments/:id/db-users', { config: { issuesCredential: true } }, async (request, reply) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const body = (request.body ?? {}) as { username?: string; database?: string; password?: unknown };
    if (!body.username) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'Username is required', 400, { field: 'username' });
    }
    // REJECT a submitted password rather than ignoring it.
    //
    // Both tenant-panel screens used to generate a password client-side, send
    // it here, and then display the value they had generated. This endpoint
    // silently discarded it and applied its own — so every database user
    // created through the panel had a password nobody had ever been shown, and
    // the failure surfaced only as "Access denied" from the tenant's
    // application. A 400 makes that divergence impossible to reintroduce
    // quietly: a client that sends a password now finds out.
    if (body.password !== undefined) {
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        'Passwords are generated by the server; do not submit one. Use the password returned in the response.',
        400,
        { field: 'password' },
      );
    }

    const password = generateSecurePassword(24);
    const ctx = await buildDbCtx(tenantId, id);
    await dbManager.createUser(ctx, body.username, password, body.database);
    reply.status(201).send(success({
      username: body.username,
      password,
      database: body.database ?? null,
    }));
  });

  // DELETE /api/v1/tenants/:tenantId/deployments/:id/db-users/:username
  app.delete('/tenants/:tenantId/deployments/:id/db-users/:username', async (request, reply) => {
    const { tenantId, id, username } = request.params as { tenantId: string; id: string; username: string };
    const ctx = await buildDbCtx(tenantId, id);
    await dbManager.dropUser(ctx, username);
    reply.status(204).send();
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/db-users/:username/password
  app.post('/tenants/:tenantId/deployments/:id/db-users/:username/password', { config: { issuesCredential: true } }, async (request) => {
    const { tenantId, id, username } = request.params as { tenantId: string; id: string; username: string };

    // See the create route: a submitted password was silently ignored while the
    // panel displayed it, so a "regenerated" password never matched the account.
    if ((request.body as { password?: unknown } | undefined)?.password !== undefined) {
      throw new ApiError(
        'INVALID_FIELD_VALUE',
        'Passwords are generated by the server; do not submit one. Use the password returned in the response.',
        400,
        { field: 'password' },
      );
    }
    const password = generateSecurePassword(24);
    const ctx = await buildDbCtx(tenantId, id);
    await dbManager.setUserPassword(ctx, username, password);
    return success({ username, password });
  });

  // ─── Database Query & Browsing Routes ───────────────────────────────────

  // POST /api/v1/tenants/:tenantId/deployments/:id/query
  // Raw SQL can drop or overwrite anything in the database: an API token
  // needs the `delete` scope for it, whatever the statement says.
  //
  // The SQL Manager sends this body as application/octet-stream — the same
  // JSON, which the edge WAF never parses into ARGS (ADR-060, WAF rule
  // 9000121): as JSON, an ordinary `SELECT … WHERE …` was refused there as SQL
  // injection. JSON stays accepted for API clients and the panel/API rollout
  // window. The parser is scoped to this route only.
  await app.register(async (scope) => {
    registerRawBodyParser(scope);

    scope.post('/tenants/:tenantId/deployments/:id/query', { config: { apiScope: 'delete' } }, async (request) => {
      const { tenantId, id } = request.params as { tenantId: string; id: string };
      const body = (request.body ?? {}) as { database?: string; query?: string };

      if (!body.database) {
        throw new ApiError('MISSING_REQUIRED_FIELD', 'Database name is required', 400, { field: 'database' });
      }
      if (!body.query) {
        throw new ApiError('MISSING_REQUIRED_FIELD', 'Query is required', 400, { field: 'query' });
      }

      const ctx = await buildDbCtx(tenantId, id);
      // The tenant's SQL runs as the tenant's administrator, never as root:
      // its privileges decide what the SQL can reach (tenant-admin.ts).
      const login = await tenantSqlLogin(id, ctx);
      let result = await dbManager.executeQuery(ctx, body.database, body.query, { as: login });
      // The error text is the tenant's to write (SIGNAL, throw): a real login
      // probe decides, at most every 30 s per instance.
      if (result.error && loginRefused(result.error, login.username) && await isStandaloneDatabase(id)
        && Date.now() - (lastSelfHeal.get(id) ?? 0) >= 30_000 && !(await tenantAdminLogsIn(ctx, login))) {
        lastSelfHeal.set(id, Date.now());
        // The password was changed in SQL: set it back to the panel's and try once more.
        try {
          await ensureTenantAdmin(ctx, login, { harden: false });
        } catch (err) {
          // The client's text may echo the platform's own statements: kept out of the answer.
          if (!(err instanceof dbManager.DbExecError)) throw err;
          request.log.warn({ err: err.message }, 'tenant administrator could not be set back');
          throw new ApiError('DB_EXEC_FAILED', 'The administrator account could not be set back to its password', 502);
        }
        result = await dbManager.executeQuery(ctx, body.database, body.query, { as: login });
      }
      return success(result);
    });
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/tables?database=mydb
  // Returns table names with sizes
  app.get('/tenants/:tenantId/deployments/:id/tables', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const query = request.query as Record<string, unknown>;
    const database = query.database as string | undefined;

    if (!database) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'database query parameter is required', 400, { field: 'database' });
    }

    const ctx = await buildDbCtx(tenantId, id);
    const tables = await dbManager.listTablesWithSize(ctx, database);
    return success(tables);
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/databases-with-size
  // Returns database names with total sizes
  app.get('/tenants/:tenantId/deployments/:id/databases-with-size', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const ctx = await buildDbCtx(tenantId, id);
    const databases = await dbManager.listDatabasesWithSize(ctx);
    return success(databases);
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/table-structure?database=mydb&table=users
  app.get('/tenants/:tenantId/deployments/:id/table-structure', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const query = request.query as Record<string, unknown>;
    const database = query.database as string | undefined;
    const table = query.table as string | undefined;

    if (!database) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'database query parameter is required', 400, { field: 'database' });
    }
    if (!table) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'table query parameter is required', 400, { field: 'table' });
    }

    const ctx = await buildDbCtx(tenantId, id);
    const columns = await dbManager.describeTable(ctx, database, table);
    return success(columns);
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/table-data?database=mydb&table=users&limit=50&offset=0&orderBy=id&orderDir=desc
  app.get('/tenants/:tenantId/deployments/:id/table-data', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const query = request.query as Record<string, unknown>;
    const database = query.database as string | undefined;
    const table = query.table as string | undefined;

    if (!database) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'database query parameter is required', 400, { field: 'database' });
    }
    if (!table) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'table query parameter is required', 400, { field: 'table' });
    }

    const limit = query.limit ? parseInt(String(query.limit), 10) : undefined;
    const offset = query.offset ? parseInt(String(query.offset), 10) : undefined;
    const orderBy = query.orderBy as string | undefined;
    const orderDir = (query.orderDir as string | undefined)?.toLowerCase() === 'desc' ? 'desc' as const : 'asc' as const;

    const ctx = await buildDbCtx(tenantId, id);
    // As the tenant's administrator: reading a view runs the tenant's code in it.
    const result = await dbManager.browseTable(ctx, database, table, { limit, offset, orderBy, orderDir }, { as: await tenantSqlLogin(id, ctx) });
    return success(result);
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/row-count?database=mydb&table=users
  app.get('/tenants/:tenantId/deployments/:id/row-count', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const query = request.query as Record<string, unknown>;
    const database = query.database as string | undefined;
    const table = query.table as string | undefined;

    if (!database) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'database query parameter is required', 400, { field: 'database' });
    }
    if (!table) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'table query parameter is required', 400, { field: 'table' });
    }

    const ctx = await buildDbCtx(tenantId, id);
    const count = await dbManager.countRows(ctx, database, table, { as: await tenantSqlLogin(id, ctx) });
    return success({ count });
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/export?database=mydb&output_path=/exports
  // Export database dump to PVC. If output_path is given, writes to PVC and returns path.
  // Otherwise returns the dump as a downloadable file (for small DBs).
  app.post('/tenants/:tenantId/deployments/:id/export', async (request, _reply) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const query = request.query as Record<string, unknown>;
    const database = query.database as string | undefined;

    if (!database) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'database query parameter is required', 400, { field: 'database' });
    }

    const { deploymentSubPath, ...ctx } = await buildDbCtx(tenantId, id);

    // PVC-based export (recommended for large databases)
    // The database name is any name the engine holds (`it's/db` included), so
    // it never reaches the PVC path raw — same charset as the backup predumps.
    const fileName = `${database.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100)}-export-${Date.now()}.sql`;
    dbManager.refuseSystemDatabaseExport(ctx.engine, database);
    const result = await dbManager.exportDatabaseToPvc(ctx, database, fileName, deploymentSubPath);

    return success({
      pvcPath: result.pvcPath,
      sizeBytes: result.sizeBytes,
      fileName,
      message: `Exported to ${result.pvcPath} (${(result.sizeBytes / 1024 / 1024).toFixed(1)} MB)`,
    });
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/import
  app.post('/tenants/:tenantId/deployments/:id/import', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const body = (request.body ?? {}) as { database?: string; sql?: string };

    if (!body.database) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'Database name is required', 400, { field: 'database' });
    }
    if (!body.sql) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'SQL content is required', 400, { field: 'sql' });
    }

    const ctx = await buildDbCtx(tenantId, id);
    // A tenant's import runs as the tenant's administrator (DEFINER clauses
    // rewritten, import-rewrite.ts), never as root.
    const result = await dbManager.importSql(ctx, body.database, body.sql, { as: await tenantSqlLogin(id, ctx) });
    return success(result);
  });

  // POST /api/v1/tenants/:tenantId/deployments/:id/import-from-file
  // Import SQL from a file on the shared PVC. The file is copied into the
  // database pod's subPath, then piped to the database CLI. Handles files of any size.
  app.post('/tenants/:tenantId/deployments/:id/import-from-file', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const body = (request.body ?? {}) as { database?: string; file_path?: string };

    if (!body.database) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'Database name is required', 400, { field: 'database' });
    }
    if (!body.file_path) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'File path is required', 400, { field: 'file_path' });
    }

    if (body.file_path.includes('..')) {
      throw new ApiError('INVALID_PATH', 'File path cannot contain ".." traversal', 400);
    }

    // Strip leading slash — the PVC file picker returns paths relative to /data/ root
    const filePath = body.file_path.replace(/^\/+/, '');

    const { deploymentSubPath, ...ctx } = await buildDbCtx(tenantId, id);
    const result = await dbManager.importSqlFromPvcFile(ctx, body.database, '', filePath, deploymentSubPath, { as: await tenantSqlLogin(id, ctx) });
    return success(result);
  });

  // GET /api/v1/tenants/:tenantId/deployments/:id/delete-preview
  app.get('/tenants/:tenantId/deployments/:id/delete-preview', async (request) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const result = await service.getDeletePreview(app.db, tenantId, id);
    return success(result);
  });

  // DELETE /api/v1/tenants/:tenantId/deployments/:id
  // ?force=true for permanent deletion (skips soft-delete)
  app.delete('/tenants/:tenantId/deployments/:id', async (request, reply) => {
    const { tenantId, id } = request.params as { tenantId: string; id: string };
    const query = request.query as Record<string, unknown>;
    const force = query.force === 'true' || query.force === '1';

    if (force) {
      const deleteData = query.deleteData === 'true' || query.deleteData === '1';
      // Opt-IN skip of the recycle bin for the data folder; absent means the
      // files stay recoverable.
      const permanentData = query.permanentData === 'true' || query.permanentData === '1';
      await service.hardDeleteDeployment(app.db, tenantId, id, getK8s(), deleteData, permanentData, request.user?.sub);
      reply.status(204).send();
    } else {
      const preview = await service.getDeletePreview(app.db, tenantId, id);
      await service.deleteDeployment(app.db, tenantId, id, getK8s());
      reply.status(200).send(success(preview));
    }
  });

  // GET /api/v1/tenants/:tenantId/resource-usage — namespace resource usage from K8s quota
  app.get('/tenants/:tenantId/resource-usage', {
    schema: {
      tags: ['Deployments'],
      summary: 'Get resource usage from K8s ResourceQuota',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const k8s = getK8s();
    if (!k8s) {
      throw new ApiError('K8S_UNAVAILABLE', 'Kubernetes cluster is not available', 503);
    }

    const namespace = await service.getTenantNamespace(app.db, tenantId);
    const quotaName = `${namespace}-quota`;

    try {
      const quota = await k8s.core.readNamespacedResourceQuota({ name: quotaName, namespace });
      const quotaObj = quota as {
        status?: {
          used?: Record<string, string>;
          hard?: Record<string, string>;
        };
      };

      const used = quotaObj.status?.used ?? {};
      const hard = quotaObj.status?.hard ?? {};

      return success({
        // ★ `requests.cpu`. The namespace quota no longer carries a
        // `limits.cpu` — it charged every container its whole ceiling and
        // became a cap on how many a tenant could run. Reading the gone key
        // would report 0 of 0 CPU to whoever calls this.
        cpu: {
          used: used['requests.cpu'] ?? used['limits.cpu'] ?? '0',
          limit: hard['requests.cpu'] ?? hard['limits.cpu'] ?? '0',
        },
        memory: { used: used['limits.memory'] ?? '0', limit: hard['limits.memory'] ?? '0' },
        storage: { used: used['requests.storage'] ?? '0', limit: hard['requests.storage'] ?? '0' },
      });
    } catch (err: unknown) {
      // If quota doesn't exist yet, return zeroes
      if (err instanceof Error && err.message.includes('HTTP-Code: 404')) {
        return success({
          cpu: { used: '0', limit: '0' },
          memory: { used: '0', limit: '0' },
          storage: { used: '0', limit: '0' },
        });
      }
      throw err;
    }
  });

  // GET /api/v1/admin/deployments — list all deployments across all tenants (admin)
  // Also aliased as GET /api/v1/admin/application-instances for backwards compat
  const adminListHandler = async (request: import('fastify').FastifyRequest) => {
    const query = request.query as Record<string, unknown>;
    const page = Math.max(1, parseInt(String(query.page ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(query.limit ?? '50'), 10) || 50));
    const statusFilter = query.status ? String(query.status) : undefined;
    const catalogFilter = query.catalog_entry_id ? String(query.catalog_entry_id) : undefined;
    const tenantFilter = query.tenant_id ? String(query.tenant_id) : undefined;
    const includeDeleted = query.include_deleted === 'true';
    const searchTerm = typeof query.search === 'string' && query.search.length > 0 ? query.search : undefined;
    const offset = (page - 1) * limit;

    const conditions = [];
    if (!includeDeleted) conditions.push(ne(deployments.status, 'deleted'));
    if (statusFilter) conditions.push(eq(deployments.status, statusFilter as typeof deployments.status.enumValues[number]));
    if (catalogFilter) conditions.push(eq(deployments.catalogEntryId, catalogFilter));
    if (tenantFilter) conditions.push(eq(deployments.tenantId, tenantFilter));
    if (searchTerm) {
      const pattern = `%${searchTerm}%`;
      const orExpr = or(
        ilike(deployments.name, pattern),
        ilike(tenants.name, pattern),
        ilike(catalogEntries.name, pattern),
        ilike(catalogEntries.code, pattern),
      );
      if (orExpr) conditions.push(orExpr);
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await app.db
      .select({
        id: deployments.id,
        name: deployments.name,
        tenantId: deployments.tenantId,
        tenantName: tenants.name,
        catalogEntryId: deployments.catalogEntryId,
        catalogEntryName: catalogEntries.name,
        catalogEntryCode: catalogEntries.code,
        catalogEntryType: catalogEntries.type,
        // How the platform reaches a database instance's administrator login
        // (db-admin-state.ts); `locked` is what Repair database access is for.
        databaseAccessMode: databaseAdminState.mode,
        status: deployments.status,
        statusMessage: deployments.statusMessage,
        lastError: deployments.lastError,
        cpuRequest: deployments.cpuRequest,
        memoryRequest: deployments.memoryRequest,
        storagePath: deployments.storagePath,
        installedVersion: deployments.installedVersion,
        replicaCount: deployments.replicaCount,
        currentNodeName: deployments.currentNodeName,
        createdAt: deployments.createdAt,
        updatedAt: deployments.updatedAt,
      })
      .from(deployments)
      .leftJoin(tenants, eq(deployments.tenantId, tenants.id))
      .leftJoin(catalogEntries, eq(deployments.catalogEntryId, catalogEntries.id))
      .leftJoin(databaseAdminState, eq(databaseAdminState.deploymentId, deployments.id))
      .where(where)
      .orderBy(desc(deployments.createdAt))
      .limit(limit)
      .offset(offset);

    const [countResult] = await app.db
      .select({ count: sql<number>`count(*)` })
      .from(deployments)
      .where(where);

    const totalCount = Number(countResult?.count ?? 0);

    return {
      data: rows,
      pagination: {
        page,
        page_size: rows.length,
        total_count: totalCount,
        total_pages: Math.ceil(totalCount / limit),
        has_more: offset + rows.length < totalCount,
      },
    };
  };

  app.get('/admin/deployments', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Deployments'], summary: 'List all deployments across tenants', security: [{ bearerAuth: [] }] },
  }, adminListHandler);

  // Backwards-compat alias
  app.get('/admin/application-instances', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Deployments'], summary: 'List all deployments (alias)', security: [{ bearerAuth: [] }] },
  }, adminListHandler);

  // POST /api/v1/admin/deployments/:id/repair-database-access
  // The platform lost its administrator login to this database instance
  // (database_admin_state.mode = 'locked'): redeploy it with the reset
  // container armed, which restores the login at start — the database restarts
  // once. The reconciler checks it again shortly after.
  app.post('/admin/deployments/:id/repair-database-access', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Deployments'], summary: 'Restore the platform\'s administrator login to a database instance', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { id } = request.params as { id: string };
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Kubernetes cluster is not available', 503);
    const [dep] = await app.db.select().from(deployments).where(eq(deployments.id, id));
    if (!dep) throw new ApiError('NOT_FOUND', 'Deployment not found', 404);
    refuseDeleted(dep, 'repair');
    // Only for what it is for: a restart of a healthy database, or of an app
    // whose root the app itself uses, is not a repair.
    if ((await adminAccountStatusOf(id, null)) === 'unavailable') {
      throw new ApiError('NOT_A_DATABASE_INSTANCE', 'Only a standalone database instance can be repaired this way', 409);
    }
    const mode = await databaseAdminMode(app.db, id);
    if (mode !== 'locked') {
      throw new ApiError('DATABASE_ACCESS_NOT_LOST', `The platform still logs in to this database (${mode ?? 'not checked yet'}): nothing to repair`, 409, { mode });
    }
    await service.redeployWithCurrentConfig(app.db, dep, k8s, { armPasswordReset: true });
    const encryptionKey = platformEncryptionKey();
    if (encryptionKey) {
      // The reset runs before the database starts; check once it is up.
      setTimeout(() => {
        void reconcileDatabaseAdminFor({ db: app.db, k8s, kubeconfigPath: kubeconfigPathOf(), encryptionKey }, id);
      }, 120_000).unref();
    }
    return success({ redeployed: true });
  });

  // POST /api/v1/admin/deployments/bulk-start
  app.post('/admin/deployments/bulk-start', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Deployments'], summary: 'Bulk start deployments', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const body = (request.body ?? {}) as { deployment_ids?: string[] };
    if (!body.deployment_ids?.length) throw new ApiError('MISSING_REQUIRED_FIELD', 'deployment_ids required', 400);

    let succeeded = 0;
    const errors: string[] = [];
    for (const depId of body.deployment_ids) {
      try {
        const [dep] = await app.db.select().from(deployments).where(eq(deployments.id, depId));
        if (!dep) { errors.push(`${depId}: not found`); continue; }
        await service.updateDeployment(app.db, dep.tenantId, depId, { status: 'running' }, getK8s());
        succeeded++;
      } catch (err) {
        errors.push(`${depId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return success({ succeeded, failed: errors.length, total: body.deployment_ids.length, errors });
  });

  // POST /api/v1/admin/deployments/bulk-stop
  app.post('/admin/deployments/bulk-stop', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Deployments'], summary: 'Bulk stop deployments', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const body = (request.body ?? {}) as { deployment_ids?: string[] };
    if (!body.deployment_ids?.length) throw new ApiError('MISSING_REQUIRED_FIELD', 'deployment_ids required', 400);

    let succeeded = 0;
    const errors: string[] = [];
    for (const depId of body.deployment_ids) {
      try {
        const [dep] = await app.db.select().from(deployments).where(eq(deployments.id, depId));
        if (!dep) { errors.push(`${depId}: not found`); continue; }
        await service.updateDeployment(app.db, dep.tenantId, depId, { status: 'stopped' }, getK8s());
        succeeded++;
      } catch (err) {
        errors.push(`${depId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return success({ succeeded, failed: errors.length, total: body.deployment_ids.length, errors });
  });

  // POST /api/v1/admin/deployments/bulk-delete (soft delete)
  app.post('/admin/deployments/bulk-delete', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Deployments'], summary: 'Bulk soft-delete deployments', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const body = (request.body ?? {}) as { deployment_ids?: string[] };
    if (!body.deployment_ids?.length) throw new ApiError('MISSING_REQUIRED_FIELD', 'deployment_ids required', 400);

    let succeeded = 0;
    const errors: string[] = [];
    for (const depId of body.deployment_ids) {
      try {
        const [dep] = await app.db.select().from(deployments).where(eq(deployments.id, depId));
        if (!dep) { errors.push(`${depId}: not found`); continue; }
        await service.deleteDeployment(app.db, dep.tenantId, depId, getK8s());
        succeeded++;
      } catch (err) {
        errors.push(`${depId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return success({ succeeded, failed: errors.length, total: body.deployment_ids.length, errors });
  });

  // ─── Admin upgrade routes ───────────────────────────────────────────────
  // GET /api/v1/admin/upgrades/overview
  //   Returns every running deployment grouped by catalog entry, with
  //   currentVersion / latestVersion / availableUpgrades counts + per-
  //   deployment preview URL. Backs the admin /upgrades page.
  app.get('/admin/upgrades/overview', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Deployments'], summary: 'Admin upgrades overview', security: [{ bearerAuth: [] }] },
  }, async () => {
    const overview = await upgradeVersion.getAdminUpgradesOverview(app.db);
    return success(overview);
  });

  // POST /api/v1/admin/deployments/bulk-upgrade
  //   body: { deployment_ids: uuid[], target_version: "5.1", force?: bool }
  //   Serial-with-skip — each failure is captured in errors[] and the loop
  //   continues. Force flag is forwarded per-deployment (only honoured for
  //   advisory apps; strict apps always reject).
  app.post('/admin/deployments/bulk-upgrade', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Deployments'], summary: 'Bulk upgrade deployments to a target version', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const parsed = batchUpgradeSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ApiError('INVALID_FIELD_VALUE', `Validation error: ${firstError.message}`, 400, { field: firstError.path.join('.') });
    }
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Cluster tenant unavailable; cannot redeploy', 503);
    let succeeded = 0;
    const errors: Array<{ deploymentId: string; error: string; code?: string }> = [];
    for (const depId of parsed.data.deployment_ids) {
      try {
        const [dep] = await app.db.select().from(deployments).where(eq(deployments.id, depId));
        if (!dep) { errors.push({ deploymentId: depId, error: 'not found' }); continue; }
        await upgradeVersion.upgradeDeploymentVersion(app.db, dep.tenantId, depId, {
          targetVersion: parsed.data.target_version,
          force: parsed.data.force,
        }, k8s);
        succeeded++;
      } catch (err) {
        if (err instanceof ApiError) {
          errors.push({ deploymentId: depId, error: err.message, code: err.code });
        } else {
          errors.push({ deploymentId: depId, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    return success({ succeeded, failed: errors.length, total: parsed.data.deployment_ids.length, errors });
  });

  // POST /api/v1/admin/deployments/:id/rollback-version — admin can roll back any deployment
  app.post('/admin/deployments/:id/rollback-version', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Deployments'], summary: 'Admin rollback a deployment version', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { id } = request.params as { id: string };
    const [dep] = await app.db.select().from(deployments).where(eq(deployments.id, id));
    if (!dep) throw new ApiError('DEPLOYMENT_NOT_FOUND', 'Deployment not found', 404);
    const k8s = getK8s();
    if (!k8s) throw new ApiError('K8S_UNAVAILABLE', 'Cluster tenant unavailable; cannot redeploy', 503);
    const updated = await upgradeVersion.rollbackDeploymentVersion(app.db, dep.tenantId, id, k8s);
    return success(updated);
  });

  // POST /api/v1/admin/deployments/reconcile — admin-only, reconcile all deployment statuses
  app.post('/admin/deployments/reconcile', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: {
      tags: ['Deployments'],
      summary: 'Reconcile all deployment statuses from K8s cluster',
      security: [{ bearerAuth: [] }],
    },
  }, async () => {
    const k8s = getK8s();
    if (!k8s) {
      return success({ checked: 0, updated: 0, errors: ['K8s cluster not available'] });
    }
    const result = await reconcileDeploymentStatuses(app.db, k8s, app.log);
    return success(result);
  });

  // POST /api/v1/admin/deployments/bulk-restart
  // Body modes:
  //   { deployment_ids: string[] } — explicit targets, NO status filter
  //     (use this to force-restart stuck deployments — pending/deploying/failed)
  //   { catalog_entry_id?: string } — fleet-wide, restricted to running rows
  //     (the original "pull & restart all WordPress instances" use case)
  app.post('/admin/deployments/bulk-restart', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: {
      tags: ['Deployments'],
      summary: 'Bulk restart deployments (force when deployment_ids given)',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const k8s = getK8s();
    if (!k8s) {
      throw new ApiError('K8S_UNAVAILABLE', 'Kubernetes cluster is not available', 503);
    }

    const body = (request.body ?? {}) as { catalog_entry_id?: string; deployment_ids?: string[] };
    const conditions = [
      ne(deployments.status, 'deleted'),
      // ADR-036: this endpoint resolves PodSpec via the catalog component
      // pipeline, which custom deployments do not participate in. Filtering
      // them out here means an operator who passes `deployment_ids`
      // including a custom row gets that row silently skipped rather than
      // a misleading 404 in the per-row error list.
      eq(deployments.source, 'catalog'),
    ];
    // Explicit ids override the running-only filter — operator chose them
    // deliberately, often to recover a stuck row that the fleet-wide filter
    // would skip silently.
    if (body.deployment_ids?.length) {
      conditions.push(inArray(deployments.id, body.deployment_ids));
    } else {
      conditions.push(eq(deployments.status, 'running'));
      if (body.catalog_entry_id) {
        conditions.push(eq(deployments.catalogEntryId, body.catalog_entry_id));
      }
    }

    const runningDeployments = await app.db
      .select({
        id: deployments.id,
        name: deployments.name,
        tenantId: deployments.tenantId,
        catalogEntryId: deployments.catalogEntryId,
      })
      .from(deployments)
      .where(and(...conditions));

    // Group by tenant for namespace lookup
    const tenantIds = [...new Set(runningDeployments.map(d => d.tenantId))];
    const tenantRows = await app.db
      .select({ id: tenants.id, kubernetesNamespace: tenants.kubernetesNamespace })
      .from(tenants)
      .where(inArray(tenants.id, tenantIds));

    const nsMap = new Map(tenantRows.map(c => [c.id, c.kubernetesNamespace]));

    let restarted = 0;
    let failed = 0;
    const errors: string[] = [];

    for (const dep of runningDeployments) {
      const namespace = nsMap.get(dep.tenantId);
      if (!namespace) continue;

      try {
        await restartDeployment(k8s, namespace, dep.name,
          await service.resolveDeploymentComponents(app.db, dep as typeof deployments.$inferSelect));
        restarted++;
      } catch (err) {
        failed++;
        errors.push(`${dep.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return success({ restarted, failed, total: runningDeployments.length, errors });
  });
}
