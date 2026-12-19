/**
 * mail-admin routes.
 *
 *   GET  /admin/mail/metrics               →  Stalwart prometheus metrics
 *                                             parsed into a small JSON card
 *                                             shape.
 *   GET  /admin/mail/queue                 →  Stalwart admin API queue
 *                                             contents (per-envelope drill-
 *                                             down for stuck messages).
 *   GET  /admin/mail/stalwart-credentials  →  {username, password} for the
 *                                             fallback-admin, so the admin
 *                                             UI can reveal + copy them.
 *                                             Gated to super_admin/admin/
 *                                             support (same as other routes).
 *   POST /admin/mail/rotate-admin-password →  (Stalwart 0.16) Generate a fresh
 *                                             password, call JMAP Principal/set
 *                                             to update the admin principal's
 *                                             secret in-flight (no Stalwart
 *                                             restart needed), then patch the
 *                                             stalwart-admin-creds k8s Secret
 *                                             mirror. super_admin only.
 *                                             Alias: rotate-stalwart-password
 *                                             (kept for back-compat).
 */

import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { assertInternalBearer, INTERNAL_BEARER_ROUTE } from './internal-bearer.js';
import { success } from '../../shared/response.js';
import { ApiError } from '../../shared/errors.js';
import * as service from './service.js';
import { readStalwartCredentials, readStalwartCredentialsAuthoritative } from './credentials.js';
import { rotateAdminPasswordViaJmap } from './rotate-jmap.js';
import { rotateWebmailMasterPassword } from './rotate-webmail-master.js';
import { readStalwartMasterUser, MASTER_SENTINEL_DOMAIN } from './stalwart-master-user.js';
import { getMailPvcStorage } from './mail-pvc.js';
import { readMailServerMemory } from './stalwart-memory.js';
import { getMailNodeStorage } from './mail-node-storage.js';
import { mailCapacityReader } from './health-capacity.js';
import { mailOutboundReader } from './health-outbound.js';
import { withMailTaskLiveness } from './task-liveness.js';
import {
  startMailArchive,
  startMailArchiveRestore,
  getMailArchiveStatus,
  getMailArchiveRun,
  listMailArchives,
} from './archive.js';
import {
  mailArchiveRestoreRequestSchema,
  mailArchiveScheduleUpdateSchema,
  mailArchiveTriggerRequestSchema,
} from '@insula/api-contracts';
import {
  getMailArchiveSchedule,
  updateMailArchiveSchedule,
} from './archive-schedule.js';
import { MAIL_ARCHIVE_ENABLED } from './archive-dormant.js';
import { getMailSnapshotStatus, triggerMailSnapshot, getMailSnapshotJobStatus } from './snapshot.js';
import { getCurrentStandbyReports, parseStandbyFailureBody, recordStandbyFailure, recordStandbyReport } from './standby-reports.js';
import {
  enrollStandbyPrepareTasks, finishStandbyPrepareOnReport, recordStandbyCopyProgress, standbyPrepareTasksFor,
} from './standby-prepare-task.js';
import { STANDBY_REPLICATOR_SELECTOR } from './standby-since.js';
import {
  getMailSnapshotSchedule,
  updateMailSnapshotSchedule,
  getMailSnapshotBackupTarget,
  updateMailSnapshotBackupTarget,
  recordMailSnapshotLastRun,
  rotateResticPassword,
} from './snapshot-settings.js';
import { getMailPlacement, updateMailPlacement } from './placement.js';
import { resolveMailEndpoints } from './mail-endpoints.js';
import type { MailEndpointSet } from '@insula/api-contracts';
import {
  startMailMigration,
  getMailMigrationStatus,
  cancelMailMigration,
  startMailRecover,
  getMailRecoveryStatus,
} from './migration.js';
import { getMailHealth } from './health.js';
import { getMailPortExposure, updateMailPortExposure } from './port-exposure.js';
import {
  mailSnapshotScheduleUpdateSchema,
  mailSnapshotBackupTargetUpdateSchema,
  mailPlacementUpdateRequestSchema,
  mailPortExposureUpdateSchema,
  mailMigrationStartRequestSchema,
  mailFailoverRequestSchema,
  mailFailbackRequestSchema,
  mailboxBackupSettingsUpdateSchema,
} from '@insula/api-contracts';
import {
  getMailboxBackupSettingsView,
  setMailboxBackupSettings,
} from '../tenant-bundles/mailbox-backup-engine.js';

/**
 * Lazy-load a CoreV1Api for the rotate-webmail-master flow's Secret
 * read. Returns null if @kubernetes/client-node cannot be loaded so the
 * `readStalwartMasterUser` fallback (compiled-in default) kicks in
 * instead of throwing. Same load pattern as `blob-store.loadK8sTenants`.
 */
async function getCoreV1ApiForRotation(
  kubeconfigPath: string | undefined,
): Promise<import('@kubernetes/client-node').CoreV1Api | null> {
  try {
    const k8s = await import('@kubernetes/client-node');
    const kc = new k8s.KubeConfig();
    if (kubeconfigPath) kc.loadFromFile(kubeconfigPath);
    else kc.loadFromCluster();
    return kc.makeApiClient(k8s.CoreV1Api);
  } catch {
    return null;
  }
}

/**
 * Mail-admin routes. GET /admin/mail/health probes the mail ENDPOINTS —
 * the nodes that publish the mail ports under the current placement +
 * port-exposure mode (mail-endpoints.ts) — and nothing else.
 */
export async function mailAdminRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requireRole('super_admin', 'admin', 'support'));
  // Note: routes that expose the cleartext Stalwart admin password
  // (`/admin/mail/stalwart-credentials` and `/admin/mail/rotate-*`) carry
  // their own narrower preHandler — see below.

  // Real mail health endpoint — actually probes pod + JMAP rather than
  // echoing system_settings. See backend/src/modules/mail-admin/health.ts.
  // 30s in-process cache; ?refresh=1 bypasses (super_admin can do this
  // from the "Re-check now" button on the new health banner).
  // SECURITY: super_admin only. Calls readStalwartCredentials and
  // dispatches kubectl exec (rocksdb probe) + outbound HTTPS with
  // admin credentials (jmap probe) + TLS handshakes (cert probe).
  // `admin`/`support` are excluded from this destructive surface.
  app.get('/admin/mail/health', { preHandler: requireRole('super_admin') }, async (req: { query: unknown }) => {
    try {
      const cfg = app.config as Record<string, unknown>;
      const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
      const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
      const k8s = createK8sClients(kubeconfigPath);
      const jmapBaseUrlRaw = (cfg.STALWART_MGMT_URL as string | undefined)
        ?? process.env.STALWART_MGMT_URL
        ?? 'http://stalwart-mgmt.mail.svc.cluster.local:8080';
      // SECURITY: the JMAP probe sends Stalwart admin credentials via
      // HTTP Basic auth to this URL. If the env var is set to an
      // external host (misconfiguration / hostile operator), those
      // credentials are exfiltrated on every health poll. Allow only
      // in-cluster Service DNS (`.svc.cluster.local`), `localhost`
      // (in-pod), or RFC-1918 / link-local IPs. Reject anything else.
      let jmapBaseUrl: string;
      try {
        const parsed = new URL(jmapBaseUrlRaw);
        const host = parsed.hostname;
        const isInCluster = host.endsWith('.svc.cluster.local') || host.endsWith('.svc');
        const isLocalhost = host === 'localhost' || host === '127.0.0.1' || host === '::1';
        const isPrivateV4 = /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(host);
        const isLinkLocalV4 = /^169\.254\./.test(host);
        const isPrivateV6 = host.toLowerCase().startsWith('fc') || host.toLowerCase().startsWith('fd') || host.toLowerCase().startsWith('fe80');
        if (!(isInCluster || isLocalhost || isPrivateV4 || isLinkLocalV4 || isPrivateV6)) {
          throw new ApiError(
            'STALWART_MGMT_URL_UNSAFE',
            `STALWART_MGMT_URL host '${host}' is not in-cluster / loopback / RFC-1918. Refusing to send admin credentials there.`,
            500,
          );
        }
        jmapBaseUrl = jmapBaseUrlRaw;
      } catch (urlErr) {
        if (urlErr instanceof ApiError) throw urlErr;
        throw new ApiError(
          'STALWART_MGMT_URL_INVALID',
          `STALWART_MGMT_URL is not a valid URL: ${(urlErr as Error).message ?? String(urlErr)}`,
          500,
        );
      }
      let creds: { user: string; password: string } | null = null;
      try {
        const c = readStalwartCredentials(process.env);
        creds = { user: c.username, password: c.password };
      } catch {
        creds = null;
      }
      // Mail hostname for TLS SNI on cert probes. Resolved from
      // webmail_settings (operator-editable); falls back to null which
      // makes the cert probe report not_implemented.
      let mailHostname: string | null = null;
      try {
        const { getWebmailSettings } = await import('../webmail-settings/service.js');
        const s = await getWebmailSettings(app.db);
        mailHostname = s.mailServerHostname ?? null;
      } catch {
        mailHostname = null;
      }
      // Mail endpoints — the nodes that publish the mail ports under the
      // current placement + port-exposure mode, with their IPv4/IPv6. Drives
      // every per-node / per-address probe (exposure, forward DNS, AAAA, PTR,
      // DNSBL); standby placement nodes come back as `untested`, and nodes
      // that are neither are not probed at all. A lookup failure is passed on
      // as `endpointsError` so the exposure probe reports it instead of
      // passing on an empty set.
      let endpoints: MailEndpointSet | undefined;
      let endpointsError: string | undefined;
      try {
        endpoints = await resolveMailEndpoints(k8s, app.db, app.log);
      } catch (err) {
        app.log.warn({ err }, 'mail-admin: mail endpoint lookup failed; per-endpoint probes skipped');
        endpointsError = err instanceof Error ? err.message : String(err);
      }
      const refresh = ((req.query as { refresh?: string } | undefined)?.refresh ?? '') === '1';
      const capacity = mailCapacityReader({
        k8s, db: app.db, kubeconfigPath, log: { warn: (...args: unknown[]) => app.log.warn(args.join(' ')) },
      });
      const outbound = mailOutboundReader({ k8s, db: app.db, kubeconfigPath });
      const result = await getMailHealth(
        { k8s, jmapBaseUrl, jmapAdminCredentials: creds, mailHostname, kubeconfigPath, endpoints, endpointsError, capacity, outbound },
        { refresh },
      );
      return success(result);
    } catch (err) {
      app.log.warn({ err }, 'mail-admin: /admin/mail/health failed');
      throw new ApiError(
        'MAIL_HEALTH_UNAVAILABLE',
        'Could not assess mail-server health — see server logs',
        503,
      );
    }
  });

  app.get('/admin/mail/metrics', async () => {
    try {
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      const result = await service.getMailMetrics(kubeconfigPath);
      return success(result);
    } catch (err) {
      // Log full error server-side; return a fixed generic message
      // to the tenant so we don't leak pod names, exec args,
      // cluster addressing, or stalwart-cli internals.
      app.log.warn({ err }, 'mail-admin: metrics fetch failed');
      throw new ApiError(
        'STALWART_METRICS_UNAVAILABLE',
        'Could not fetch Stalwart metrics — see server logs',
        503,
      );
    }
  });

  // Security review HIGH-2 fix: scope to super_admin only.
  // `support` and `admin` previously inherited the route-wide gate but
  // these are lower-privilege roles that should not see Stalwart's
  // cleartext admin password (which would let them bypass platform
  // audit trails by talking to Stalwart's JMAP/web-admin directly).
  app.get('/admin/mail/stalwart-credentials', {
    preHandler: requireRole('super_admin'),
    // Hands out the mail server's admin password: not to a read-only token.
    config: { issuesCredential: true },
  }, async (req) => {
    try {
      // Read the Secret itself, not platform-api's mount of it. Kubelet
      // refreshes a mounted Secret up to ~60s late, and the admin panel's
      // credentials query is staleTime:0 / refetchOnMount:'always' — so right
      // after a rotation that refetch used to read the stale FILE and replace
      // the correct password the mutation had just seeded with the OLD one.
      // Falls back to the file/env reader if the API read fails.
      return success(await readStalwartCredentialsAuthoritative(
        process.env,
        async (ns, name) => {
          const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
          const k8s = createK8sClients(process.env.KUBECONFIG_PATH);
          const res = await k8s.core.readNamespacedSecret({ name, namespace: ns });
          return res.data as Record<string, string> | undefined;
        },
      ));
    } catch (err) {
      // Audit the *attempt*, not the creds.
      app.log.warn({ err, userId: req.user?.sub }, 'mail-admin: stalwart-credentials read failed');
      throw new ApiError(
        'STALWART_CREDENTIALS_UNAVAILABLE',
        'Stalwart admin credentials are not configured on this platform.',
        503,
      );
    }
  });

  // Stalwart 0.16: JMAP-backed admin password rotation.
  // New canonical route name. No Stalwart StatefulSet restart required —
  // JMAP Principal/set updates the admin secret in-flight.
  const handleRotateAdminPassword = async (req: { user?: { sub?: string } }) => {
    const cfg = app.config as Record<string, unknown>;
    const userId = req.user?.sub ?? 'unknown';
    const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
    app.log.warn({ userId }, 'mail-admin: rotate-admin-password requested (JMAP)');

    // Register the chip task — the verify-loop after JMAP rotation can
    // take 30-60s as Stalwart pods recycle. Wired via the Task Tracker
    // helper so the operator sees a spinning chip + completion toast.
    // Best-effort: tracker errors must not fail the rotation itself.
    // Cannot use tracked() because the task id must span two logically
    // separate async paths (rotation + best-effort blocklist purge).
    let taskId: string | null = null;
    if (req.user?.sub) {
      try {
        const { start: startTask } = await import('../tasks/service.js');
        const { toSafeText } = await import('@insula/api-contracts');
        const started = await startTask(app.db, {
          kind: 'mail.rotate',
          scope: 'admin',
          userId: req.user.sub,
          label: toSafeText('Rotate Stalwart admin password'),
          target: { type: 'route', href: '/email/settings' },
        });
        taskId = started.id;
      } catch (taskErr) {
        app.log.warn(
          { err: taskErr instanceof Error ? taskErr.message : String(taskErr) },
          'mail-admin: task tracker enroll failed (non-fatal)',
        );
      }
    }

    try {
      const result = await rotateAdminPasswordViaJmap({
        kubeconfigPath,
        stalwartNamespace: 'mail',
        secretName: 'stalwart-admin-creds',
        // platform-api reads /etc/stalwart-creds/ADMIN_SECRET_PLAIN
        // from a volume mount of platform/platform-stalwart-creds.
        // Mirror the rotated password into that Secret so platform-api
        // picks it up on the next kubelet refresh (~60s) without needing
        // a pod restart.
        mirrorNamespace: 'platform',
        mirrorSecretName: 'platform-stalwart-creds',
        username: readStalwartCredentials(process.env).username,
        // hardening: explicitly recycle Stalwart pods between
        // Secret-patch and verify so the verify-loop probes pods that
        // have the NEW env var (avoiding drift caused by Reloader's
        // async rollout). See rotate-jmap.ts comment block + memory.
        recyclePodsBeforeVerify: true,
      });

      // hardening: best-effort purge of cluster-internal
      // BlockedIp entries. The rotation churn may have left platform-api
      // pod IPs and/or hostNetwork node IPs in Stalwart's auth-rate-limit
      // blocklist. Leaving them blocks operator iframe logins (nginx-
      // ingress proxies from a node IP that may still be blocklisted).
      // Failures are logged but do not fail the rotation.
      try {
        const { purgeClusterInternalBlockedIps } = await import('./purge-blocked-ips.js');
        const podCidrV4 = (process.env.PLATFORM_POD_CIDR_V4?.trim() || '10.42.0.0/16');
        const purgeResult = await purgeClusterInternalBlockedIps({
          kubeconfigPath,
          podCidrV4,
        });
        app.log.warn({
          userId,
          rotatedAt: result.rotatedAt,
          recycle: result.recycleResult,
          purgedBlockedIps: purgeResult.purgedCount,
          purgeRan: purgeResult.ran,
        }, 'mail-admin: rotation succeeded (JMAP) + cluster blocklist purged');
      } catch (purgeErr) {
        app.log.warn({
          userId,
          err: purgeErr instanceof Error ? purgeErr.message : String(purgeErr),
        }, 'mail-admin: blocklist purge failed (non-fatal — rotation already succeeded)');
      }

      if (taskId) {
        try {
          const { finish: finishTask } = await import('../tasks/service.js');
          await finishTask(app.db, taskId, { status: 'succeeded' });
        } catch (taskErr) {
          app.log.warn(
            { err: taskErr instanceof Error ? taskErr.message : String(taskErr) },
            'mail-admin: task tracker finalize (success) failed (non-fatal)',
          );
        }
      }

      return success(result);
    } catch (err) {
      app.log.error({ err, userId }, 'mail-admin: rotation failed');
      if (taskId) {
        try {
          const { finish: finishTask } = await import('../tasks/service.js');
          const errMsg = err instanceof Error ? err.message : String(err);
          await finishTask(app.db, taskId, { status: 'failed', error: errMsg });
        } catch (taskErr) {
          app.log.warn(
            { err: taskErr instanceof Error ? taskErr.message : String(taskErr) },
            'mail-admin: task tracker finalize (failure) failed (non-fatal)',
          );
        }
      }
      if (err instanceof ApiError) throw err;
      throw new ApiError(
        'STALWART_ROTATION_FAILED',
        'Stalwart admin password rotation failed. See server logs.',
        500,
      );
    }
  };

  // Canonical 0.16 route
  app.post('/admin/mail/rotate-admin-password', { preHandler: requireRole('super_admin') }, handleRotateAdminPassword);

  // Legacy alias — keeps the frontend hook working without a breaking change
  // until we rename the UI label in a follow-up.
  app.post('/admin/mail/rotate-stalwart-password', { preHandler: requireRole('super_admin') }, handleRotateAdminPassword);

  // Re-provision Stalwart (Domain + AcmeProvider + Cert Management + 3
  // required NetworkListeners + AcmeRenewal task). Idempotent — every
  // step checks for existence before creating, never destroys
  // operator-customized objects. Same code path as the 30-min scheduled
  // reconciler, just triggered on-demand by the operator's "Re-provision"
  // button. Returns the result so the UI can show "what changed".
  app.post(
    '/admin/mail/stalwart-reprovision',
    // Match the rotate-admin-password / rotate-stalwart-password
    // privilege level — `requireRole('admin')` excludes super_admin
    // (the role check is exact, not hierarchical), which would lock
    // the actual operator out of their own re-provision button.
    { preHandler: requireRole('super_admin') },
    async (req: { user?: { sub?: string } }) => {
      const { runStalwartDomainReconcile } = await import('./stalwart-domain-reconciler.js');
      const { RUN_WAIT_MS, jobAlreadyRunning } = await import('../../shared/exclusive-run.js');
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const cfg = app.config as Record<string, unknown>;
      const k8s = createK8sClients(cfg.KUBECONFIG_PATH as string | undefined);
      app.log.warn(
        { userId: req.user?.sub ?? 'unknown' },
        'mail-admin: operator-triggered Stalwart re-provision',
      );
      const run = await runStalwartDomainReconcile({
        core: k8s.core,
        // Wire `custom` so the operator "Re-provision Stalwart" button
        // also reconciles the ACME HTTP-01 override IngressRoute
        // (stalwart-mail-acme-override) — step 1b is skipped when custom
        // is absent, which would otherwise leave a renamed mail host
        // without its challenge route on a manual re-provision.
        custom: k8s.custom,
        db: app.db,
        kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        logger: {
          warn: (...args: unknown[]) => app.log.warn(args.join(' ')),
          info: (...args: unknown[]) => app.log.info(args.join(' ')),
        },
      }, { waitMs: RUN_WAIT_MS, log: app.log });
      if (!run.ran) throw jobAlreadyRunning('A mail server re-provision', 'stalwart-domain-reconciler');
      return success(run.value);
    },
  );

  // Cut 3: rotate the Stalwart `master@local.host` Account
  // password (consumed by Roundcube's jwt_auth plugin for IMAP master-
  // user impersonation). Same JMAP+Secret mechanics as the admin route
  // but targets `mail-secrets/STALWART_MASTER_PASSWORD` and rolls
  // the Roundcube Deployment afterwards (Roundcube reads the env var
  // at process start, not via volume-mount refresh).
  const handleRotateWebmailMasterPassword = async (req: { user?: { sub?: string } }) => {
    const cfg = app.config as Record<string, unknown>;
    const userId = req.user?.sub ?? 'unknown';
    app.log.warn({ userId }, 'mail-admin: rotate-webmail-master-password requested');
    try {
      // Resolve the master principal's FQDN from the live Secret so the
      // rotation flow scopes the JMAP lookup (and the auto-reseed
      // create-target) to the exact Domain. Splits `master@local.host` →
      // masterUsername=`master`, principalDomain=`local.host`. The
      // compiled-in fallback is now the sentinel itself (a valid auth
      // Domain), so an unreadable Secret degrades to self-healing the
      // sentinel master rather than a hard error.
      const masterFqdn = await readStalwartMasterUser(
        await getCoreV1ApiForRotation(cfg.KUBECONFIG_PATH as string | undefined),
      );
      const atIdx = masterFqdn.lastIndexOf('@');
      if (atIdx < 1 || atIdx === masterFqdn.length - 1) {
        throw new ApiError(
          'WEBMAIL_MASTER_FQDN_MALFORMED',
          'mail-secrets STALWART_MASTER_USER is not a full email address (no @ separator or empty local/domain part).',
          500,
        );
      }
      const masterUsername = masterFqdn.slice(0, atIdx);
      const principalDomain = masterFqdn.slice(atIdx + 1).toLowerCase();

      // Security defence-in-depth: refuse to rotate + auto-reseed unless
      // the Secret's recorded Domain is the FIXED master sentinel
      // (`local.host`). Without this an attacker with write access to
      // `mail/mail-secrets` could swap `STALWART_MASTER_USER` to
      // `master@<their-tenant-domain>` and the rotation flow would
      // happily create a working master principal under that tenant's
      // Domain — a one-click platform-wide mail backdoor.
      //
      // Pre- this guard compared against the live mail hostname
      // (`mail.<apex>`), which BROKE every rotation after a mail-domain
      // rename (the Secret still pointed at `mail.<oldApex>`). The master
      // is now decoupled from the mail domain — it lives on the sentinel
      // permanently — so the expected value is constant. A legacy install
      // whose Secret still reads `master@mail.<oldApex>` will mismatch
      // here (operator-fixable): run the in-pod `platform-ops mail
      // rotate-master` CLI, which has no guard, targets the sentinel, and
      // re-stamps STALWART_MASTER_USER to `master@local.host`.
      if (principalDomain !== MASTER_SENTINEL_DOMAIN) {
        app.log.error({
          userId,
          observedPrincipalDomain: principalDomain,
          expectedPrincipalDomain: MASTER_SENTINEL_DOMAIN,
        }, 'mail-admin: refusing to rotate webmail master — Secret-recorded Domain is not the master sentinel (possible Secret tampering OR pre-sentinel legacy install)');
        throw new ApiError(
          'WEBMAIL_MASTER_DOMAIN_MISMATCH',
          `Refusing to rotate — mail-secrets STALWART_MASTER_USER points at Domain '${principalDomain}' but the master sentinel is '${MASTER_SENTINEL_DOMAIN}'. Run 'platform-ops mail rotate-master' in the platform-api pod to migrate, then retry.`,
          409,
        );
      }

      const result = await rotateWebmailMasterPassword({
        kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        masterUsername,
        principalDomain,
      });
      app.log.warn({ userId, rotatedAt: result.rotatedAt, principalDomain }, 'mail-admin: webmail master rotation succeeded');
      return success(result);
    } catch (err) {
      app.log.error({ err, userId }, 'mail-admin: webmail master rotation failed');
      if (err instanceof ApiError) throw err;
      throw new ApiError(
        'WEBMAIL_MASTER_ROTATION_FAILED',
        'Webmail master password rotation failed. See server logs.',
        500,
      );
    }
  };
  app.post(
    '/admin/mail/rotate-webmail-master-password',
    { preHandler: requireRole('super_admin') },
    handleRotateWebmailMasterPassword,
  );

  // ─── Mail PVC storage (Stalwart data) ─────────────────────────────
  // GET reads live size + capacity + StorageClass.allowVolumeExpansion
  // + (best-effort) used/free from a df probe inside the Stalwart pod.
  // Post-RocksDB-migration the data PVC is the
  // stalwart-data local-path volume; pre-migration this read the
  // mail-pg-1 CNPG PVC. PATCH online-grow was removed in the
  // streamline because local-path doesn't enforce quotas
  // (`requests.storage` is informational after creation).
  app.get(
    '/admin/mail/pvc/storage',
    { preHandler: requireRole('super_admin') },
    async () => {
      const cfg = app.config as Record<string, unknown>;
      try {
        const result = await getMailPvcStorage({
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err }, 'mail-admin: pvc storage read failed');
        throw new ApiError(
          'MAIL_PVC_READ_FAILED',
          'Could not read Stalwart data PVC state — see server logs',
          503,
        );
      }
    },
  );
  // ci-no-longhorn: ignore

  // ─── Mail-server memory (Email → Settings card) ──────────────────
  // Stalwart's process memory, its container limit and the last 7 days,
  // from vmsingle (stalwart-memory.ts). Read-only, no credentials, so the
  // route-wide admin/support gate applies.
  app.get('/admin/mail/server/memory', async () => {
    const cfg = app.config as Record<string, unknown>;
    try {
      const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
      const { core } = createK8sClients(cfg.KUBECONFIG_PATH as string | undefined);
      const result = await readMailServerMemory({ db: app.db, core, logger: app.log });
      return success(result);
    } catch (err) {
      app.log.warn({ err }, 'mail-admin: mail-server memory read failed');
      throw new ApiError(
        'MAIL_SERVER_MEMORY_UNAVAILABLE',
        'Could not read the mail server\'s memory from the metrics store — see server logs',
        503,
      );
    }
  });

  // ─── Per-mail-node storage cards ────────────────────────────────
  // Returns one entry per mail-relevant node (active + placement
  // slots + standby-labelled). Drives the Storage tab on the
  // /email/operations page — see frontend/components/email/
  // MailNodeStorageCards.tsx. Best-effort: any failed sub-probe
  // yields null for that field, not a 503 on the whole response.
  app.get(
    '/admin/mail/storage/per-node',
    { preHandler: requireRole('super_admin') },
    async () => {
      const cfg = app.config as Record<string, unknown>;
      const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
      try {
        const k8s = await import('@kubernetes/client-node');
        const kc = new k8s.KubeConfig();
        if (kubeconfigPath) kc.loadFromFile(kubeconfigPath);
        else kc.loadFromCluster();
        const core = kc.makeApiClient(k8s.CoreV1Api);
        const exec = new k8s.Exec(kc);
        const placement = await getMailPlacement(app.db, { kubeconfigPath });
        const nodes = await getMailNodeStorage({
          core,
          exec,
          db: app.db,
          placement: {
            activeNode: placement.activeNode,
            primaryNode: placement.primaryNode,
            secondaryNode: placement.secondaryNode,
            tertiaryNode: placement.tertiaryNode,
          },
          logger: { warn: (...args: unknown[]) => app.log.warn(args.join(' ')) },
        });
        return success({ nodes });
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err }, 'mail-admin: per-node storage read failed');
        throw new ApiError(
          'MAIL_NODE_STORAGE_FAILED',
          'Could not read per-node mail storage — see server logs',
          503,
        );
      }
    },
  );

  // ─── Stalwart BlobStore routes REMOVED ─────
  // The blob-store switch feature was fenced: the platform stays on the
  // Default (RocksDB) blob store. The former GET/PATCH /admin/mail/blob-store
  // + jobs/:name routes were inoperative as shipped (BlobStore updates only
  // apply on Stalwart restart; S3 cli field shapes were schema-invalid; the
  // CIFS Deployment patch is stripped by Flux drift correction within 1m).
  // The implementation was fully deleted (remnant cleanup) —
  // findings + validated migration mechanics live in ADR-046 and
  // docs/operations/STALWART_BLOB_STORE_MIGRATION.md; code in git history.

  app.get('/admin/mail/queue', async () => {
    try {
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      const result = await service.getMailQueue(kubeconfigPath);
      if (result.status >= 400) {
        throw new ApiError(
          'STALWART_QUEUE_ERROR',
          'Stalwart queue API returned an error — see server logs',
          502,
        );
      }
      return success(result.raw);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      // Same generic-message principle as the metrics route.
      app.log.warn({ err }, 'mail-admin: queue fetch failed');
      throw new ApiError(
        'STALWART_QUEUE_UNAVAILABLE',
        'Could not fetch Stalwart queue — see server logs',
        503,
      );
    }
  });

  // ─── Stalwart DataStore snapshot ─────────────────────────────────
  // GET  /admin/mail/snapshot-status     — CronJob state + last snapshot time
  // POST /admin/mail/snapshot/trigger    — spawn a one-shot manual snapshot Job
  // GET  /admin/mail/snapshot/jobs/:name — poll Job status + pod log tail
  app.get(
    '/admin/mail/snapshot-status',
    { preHandler: requireRole('super_admin') },
    async () => {
      const cfg = app.config as Record<string, unknown>;
      try {
        const result = await getMailSnapshotStatus({
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
          db: app.db,
        });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err }, 'mail-admin: snapshot status read failed');
        throw new ApiError(
          'SNAPSHOT_STATUS_READ_FAILED',
          'Could not read Stalwart snapshot status — see server logs',
          503,
        );
      }
    },
  );

  app.post(
    '/admin/mail/snapshot/trigger',
    { preHandler: requireRole('super_admin') },
    async (req: { user?: { sub?: string } }) => {
      const cfg = app.config as Record<string, unknown>;
      const userId = req.user?.sub ?? 'unknown';
      const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
      app.log.warn({ userId }, 'mail-admin: manual snapshot trigger requested');
      try {
        // db MUST be threaded here: it drives the DR-safety writable-guard
        // AND the target-bound check behind the local-only `warning` field —
        // without it the guard silently skips and the warning always fires.
        const result = await triggerMailSnapshot({ kubeconfigPath, db: app.db });
        app.log.warn({ userId, jobName: result.jobName }, 'mail-admin: manual snapshot Job created');

        // Task-center wiring: chip + modal for the
        // spawned Job. The existing SnapshotJobStatusPanel polls
        // /admin/mail/snapshot/jobs/:name; the chip's modal does the
        // same via MailTaskProgressModal. Background watcher updates
        // the task as the Job advances.
        let taskId: string | null = null;
        if (req.user?.sub) {
          try {
            const { start: startTask, progress: progressTask, finish: finishTask } =
              await import('../tasks/service.js');
            const { toSafeText } = await import('@insula/api-contracts');
            const started = await startTask(app.db, {
              kind: 'mail.snapshot.trigger',
              refId: result.jobName,
              scope: 'admin',
              userId: req.user.sub,
              label: toSafeText(`Mail snapshot: ${result.jobName}`),
              target: {
                type: 'modal',
                modal: 'mail-operation',
                modalProps: { jobName: result.jobName },
              },
              progressPct: 5,
              progressText: toSafeText('Snapshot Job created — waiting for pod scheduling'),
              details: {
                jobName: result.jobName,
                steps: [
                  { name: 'Create snapshot Job', state: 'done' },
                  { name: 'Wait for pod to start', state: 'running' },
                  { name: 'Run restic backup', state: 'pending' },
                  { name: 'Job complete', state: 'pending' },
                ],
              },
            });
            taskId = started.id;

            // Background watcher polls the Job status every 5s and
            // finalises the task when Complete or Failed. Best-effort —
            // a missed Job state still leaves the chip showing
            // "running" until terminal cleanup kicks in.
            void (async () => {
              const deadline = Date.now() + 30 * 60 * 1000; // 30 min cap
              let lastState = 'running';
              while (Date.now() < deadline) {
                try {
                  const status = await getMailSnapshotJobStatus(result.jobName, { kubeconfigPath });
                  // status.status is 'pending'|'running'|'succeeded'|'failed'
                  if (status.status === 'succeeded') {
                    await finishTask(app.db, taskId!, {
                      status: 'succeeded',
                      text: toSafeText(`Snapshot complete (${status.completedAt ?? 'now'})`),
                      detailsPatch: {
                        jobName: result.jobName,
                        steps: [
                          { name: 'Create snapshot Job', state: 'done' },
                          { name: 'Wait for pod to start', state: 'done' },
                          { name: 'Run restic backup', state: 'done' },
                          { name: 'Job complete', state: 'done' },
                        ],
                      },
                    });
                    return;
                  }
                  if (status.status === 'failed') {
                    await finishTask(app.db, taskId!, {
                      status: 'failed',
                      error: status.failureReason ?? 'Snapshot Job failed',
                      detailsPatch: {
                        jobName: result.jobName,
                        steps: [
                          { name: 'Create snapshot Job', state: 'done' },
                          { name: 'Wait for pod to start', state: 'done' },
                          { name: 'Run restic backup', state: 'failed' },
                          { name: 'Job complete', state: 'pending' },
                        ],
                      },
                    });
                    return;
                  }
                  if (status.status !== lastState) {
                    lastState = status.status;
                    await progressTask(app.db, taskId!, {
                      pct: status.status === 'running' ? 50 : 10,
                      text: toSafeText(`Snapshot Job ${status.status}`),
                      detailsPatch: {
                        jobName: result.jobName,
                        steps: [
                          { name: 'Create snapshot Job', state: 'done' },
                          { name: 'Wait for pod to start', state: status.status === 'queued' ? 'running' : 'done' },
                          { name: 'Run restic backup', state: status.status === 'running' ? 'running' : 'pending' },
                          { name: 'Job complete', state: 'pending' },
                        ],
                      },
                    });
                  }
                } catch {
                  /* ignore — retry next tick */
                }
                await new Promise((r) => setTimeout(r, 5_000));
              }
              // Timed out — finalise as failed so the chip clears.
              try {
                await finishTask(app.db, taskId!, {
                  status: 'failed',
                  error: 'Snapshot watcher timed out after 30 min — check Job status manually',
                });
              } catch { /* best-effort */ }
            })();
          } catch (taskErr) {
            app.log.warn(
              { err: taskErr instanceof Error ? taskErr.message : String(taskErr) },
              'mail-admin: snapshot task-center enroll failed (non-fatal)',
            );
          }
        }

        return success({ ...result, taskId });
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: snapshot trigger failed');
        throw new ApiError(
          'SNAPSHOT_TRIGGER_FAILED',
          'Could not trigger Stalwart snapshot — see server logs',
          500,
        );
      }
    },
  );

  app.get(
    '/admin/mail/snapshot/jobs/:name',
    { preHandler: requireRole('super_admin') },
    async (req: { params: unknown }) => {
      const cfg = app.config as Record<string, unknown>;
      const params = req.params as { name?: string };
      const name = params.name ?? '';
      // Whitelist on shape — guards against fetching arbitrary Jobs via this route.
      if (!/^stalwart-snapshot-[a-z0-9-]+$/.test(name)) {
        throw new ApiError(
          'SNAPSHOT_JOB_INVALID_NAME',
          'job name must match the stalwart-snapshot-<id> shape',
          400,
        );
      }
      try {
        const result = await getMailSnapshotJobStatus(name, {
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err, name }, 'mail-admin: snapshot job status failed');
        throw new ApiError(
          'SNAPSHOT_JOB_STATUS_FAILED',
          'Could not read snapshot Job status — see server logs',
          503,
        );
      }
    },
  );

  // ─── App-level archive (stalwart -e) ──────────────────────────────
  // Distinct from the continuous restic backup. Operator-triggered,
  // briefly disruptive (~60-120s), produces a store-agnostic LZ4
  // export. See archive.ts for full architecture notes.
  //
  // GET  /admin/mail/archive-status            — summary card payload
  // GET  /admin/mail/archive-runs              — paginated list for the table
  // GET  /admin/mail/archive-runs/:id          — single run (UI polling)
  // POST /admin/mail/archive/trigger           — start a new run
  // POST /admin/mail/archive/restore           — restore from a past run
  //
  // DORMANT: the mail archive is switched off (archive-dormant.ts), so none of
  // these routes is registered.
  if (MAIL_ARCHIVE_ENABLED) {
    app.get(
      '/admin/mail/archive-status',
      { preHandler: requireRole('super_admin') },
      async () => {
        const cfg = app.config as Record<string, unknown>;
        try {
          const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
          const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
          const k8s = createK8sClients(kubeconfigPath);
          const result = await getMailArchiveStatus({ ...k8s, db: app.db, kubeconfigPath });
          return success(result);
        } catch (err) {
          if (err instanceof ApiError) throw err;
          app.log.warn({ err }, 'mail-admin: archive status read failed');
          throw new ApiError(
            'MAIL_ARCHIVE_STATUS_FAILED',
            'Could not read mail archive status — see server logs',
            503,
          );
        }
      },
    );

    app.get(
      '/admin/mail/archive-runs',
      { preHandler: requireRole('super_admin') },
      async (req: { query: unknown }) => {
        const cfg = app.config as Record<string, unknown>;
        const q = (req.query ?? {}) as { limit?: string; offset?: string };
        // Cap limit to 100 to match the platform PaginationParams contract.
        const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20) || 20));
        const offset = Math.max(0, Number(q.offset ?? 0) || 0);
        try {
          const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
          const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
          const k8s = createK8sClients(kubeconfigPath);
          const result = await listMailArchives({ limit, offset }, { ...k8s, db: app.db, kubeconfigPath });
          return success(result);
        } catch (err) {
          if (err instanceof ApiError) throw err;
          app.log.warn({ err }, 'mail-admin: archive list failed');
          throw new ApiError('MAIL_ARCHIVE_LIST_FAILED', 'Could not list mail archives — see server logs', 503);
        }
      },
    );

    app.get(
      '/admin/mail/archive-runs/:id',
      { preHandler: requireRole('super_admin') },
      async (req: { params: unknown }) => {
        const cfg = app.config as Record<string, unknown>;
        const p = (req.params ?? {}) as { id?: string };
        if (!p.id || !/^[a-f0-9-]{36}$/.test(p.id)) {
          throw new ApiError('MAIL_ARCHIVE_RUN_INVALID_ID', 'archive run id must be a UUID', 400);
        }
        try {
          const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
          const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
          const k8s = createK8sClients(kubeconfigPath);
          const result = await getMailArchiveRun(p.id, { ...k8s, db: app.db, kubeconfigPath });
          return success(result);
        } catch (err) {
          if (err instanceof ApiError) throw err;
          app.log.warn({ err, runId: p.id }, 'mail-admin: archive run read failed');
          throw new ApiError(
            'MAIL_ARCHIVE_RUN_READ_FAILED',
            'Could not read archive run — see server logs',
            503,
          );
        }
      },
    );

    app.post(
      '/admin/mail/archive/trigger',
      { preHandler: requireRole('super_admin') },
      async (req: { body: unknown; user?: { sub?: string } }) => {
        const cfg = app.config as Record<string, unknown>;
        const userId = req.user?.sub ?? 'unknown';
        // Body is optional — empty body is fine and means "default mode".
        const parsed = mailArchiveTriggerRequestSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new ApiError(
            'VALIDATION_ERROR',
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '),
            400,
          );
        }
        const mode = parsed.data.mode; // undefined → orchestrator default (no_downtime)
        app.log.warn(
          { userId, mode: mode ?? 'default(no_downtime)' },
          mode === 'downtime'
            ? 'mail-admin: archive trigger requested (will incur ~60-120s mail downtime)'
            : 'mail-admin: archive trigger requested (no-downtime path)',
        );
        try {
          const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
          const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
          const k8s = createK8sClients(kubeconfigPath);
          const result = await startMailArchive(
            { ...k8s, db: app.db, kubeconfigPath, userId },
            { mode },
          );
          app.log.warn({ userId, runId: result.runId }, 'mail-admin: archive run started');
          return success(result);
        } catch (err) {
          if (err instanceof ApiError) throw err;
          app.log.error({ err, userId }, 'mail-admin: archive trigger failed');
          throw new ApiError(
            'MAIL_ARCHIVE_TRIGGER_FAILED',
            'Could not start mail archive — see server logs',
            500,
          );
        }
      },
    );

    app.post(
      '/admin/mail/archive/restore',
      { preHandler: requireRole('super_admin') },
      async (req: { body: unknown; user?: { sub?: string } }) => {
        const cfg = app.config as Record<string, unknown>;
        const userId = req.user?.sub ?? 'unknown';
        const parsed = mailArchiveRestoreRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ApiError(
            'VALIDATION_ERROR',
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '),
            400,
          );
        }
        // DESTRUCTIVE — replaces live mail data with the archive contents.
        app.log.warn(
          { userId, sourceRunId: parsed.data.runId },
          'mail-admin: ARCHIVE RESTORE requested — live mail data will be replaced',
        );
        try {
          const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
          const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
          const k8s = createK8sClients(kubeconfigPath);
          const result = await startMailArchiveRestore(parsed.data.runId, {
            ...k8s,
            db: app.db,
            kubeconfigPath,
            userId,
          });
          app.log.warn(
            { userId, restoreRunId: result.runId, sourceRunId: parsed.data.runId },
            'mail-admin: archive restore started',
          );
          return success(result);
        } catch (err) {
          if (err instanceof ApiError) throw err;
          app.log.error({ err, userId }, 'mail-admin: archive restore failed');
          throw new ApiError(
            'MAIL_ARCHIVE_RESTORE_FAILED',
            'Could not start mail archive restore — see server logs',
            500,
          );
        }
      },
    );

    // ─── Archive schedule (0107: fixed-interval cron, in-process timer) ───────
    app.get(
      '/admin/mail/archive/schedule',
      { preHandler: requireRole('super_admin', 'admin', 'support') },
      async () => {
        try {
          const result = await getMailArchiveSchedule(app.db);
          return success(result);
        } catch (err) {
          if (err instanceof ApiError) throw err;
          app.log.error({ err }, 'mail-admin: archive schedule read failed');
          throw new ApiError(
            'MAIL_ARCHIVE_SCHEDULE_READ_FAILED',
            'Could not read mail archive schedule — see server logs',
            500,
          );
        }
      },
    );

    app.patch(
      '/admin/mail/archive/schedule',
      { preHandler: requireRole('super_admin') },
      async (req: { body: unknown; user?: { sub?: string } }) => {
        const userId = req.user?.sub ?? 'unknown';
        const parsed = mailArchiveScheduleUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ApiError(
            'VALIDATION_ERROR',
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '),
            400,
          );
        }
        app.log.warn(
          { userId, interval: parsed.data.interval, hourUtc: parsed.data.hourUtc, weekdayUtc: parsed.data.weekdayUtc },
          'mail-admin: archive schedule update requested',
        );
        try {
          const result = await updateMailArchiveSchedule(parsed.data, app.db);
          return success(result);
        } catch (err) {
          if (err instanceof ApiError) throw err;
          app.log.error({ err, userId }, 'mail-admin: archive schedule update failed');
          throw new ApiError(
            'MAIL_ARCHIVE_SCHEDULE_UPDATE_FAILED',
            'Could not update mail archive schedule — see server logs',
            500,
          );
        }
      },
    );
  }

  // ─── Snapshot schedule ────────────────────────────────────────────
  app.get(
    '/admin/mail/snapshot-schedule',
    { preHandler: requireRole('super_admin') },
    async () => {
      const cfg = app.config as Record<string, unknown>;
      try {
        const result = await getMailSnapshotSchedule(app.db, {
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err }, 'mail-admin: snapshot schedule read failed');
        throw new ApiError(
          'SNAPSHOT_SCHEDULE_READ_FAILED',
          'Could not read snapshot schedule — see server logs',
          503,
        );
      }
    },
  );

  app.patch(
    '/admin/mail/snapshot-schedule',
    { preHandler: requireRole('super_admin') },
    async (req: { body: unknown; user?: { sub?: string } }) => {
      const cfg = app.config as Record<string, unknown>;
      const userId = req.user?.sub ?? 'unknown';
      const parsed = mailSnapshotScheduleUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')}: ${i.message}`).join(', '),
          400,
        );
      }
      app.log.warn({ userId, scheduleExpression: parsed.data.scheduleExpression }, 'mail-admin: snapshot schedule update requested');
      try {
        const result = await updateMailSnapshotSchedule(parsed.data, app.db, {
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        });
        app.log.warn({ userId, scheduleExpression: parsed.data.scheduleExpression }, 'mail-admin: snapshot schedule updated');
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: snapshot schedule update failed');
        throw new ApiError(
          'SNAPSHOT_SCHEDULE_UPDATE_FAILED',
          'Snapshot schedule update failed — see server logs',
          500,
        );
      }
    },
  );

  // ─── Snapshot backup target ───────────────────────────────────────
  app.get(
    '/admin/mail/snapshot-backup-target',
    { preHandler: requireRole('super_admin') },
    async () => {
      try {
        const result = await getMailSnapshotBackupTarget(app.db);
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err }, 'mail-admin: snapshot backup target read failed');
        throw new ApiError(
          'SNAPSHOT_BACKUP_TARGET_READ_FAILED',
          'Could not read snapshot backup target — see server logs',
          503,
        );
      }
    },
  );

  app.patch(
    '/admin/mail/snapshot-backup-target',
    { preHandler: requireRole('super_admin') },
    async (req: { body: unknown; user?: { sub?: string } }) => {
      const cfg = app.config as Record<string, unknown>;
      const userId = req.user?.sub ?? 'unknown';
      const parsed = mailSnapshotBackupTargetUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')}: ${i.message}`).join(', '),
          400,
        );
      }
      // Align with backup-config/routes.ts:29 — fall back to the
      // zero-key when PLATFORM_ENCRYPTION_KEY isn't set, so dev + staging
      // environments (where the env var was never wired) can still
      // exercise the backup-target setter. Production clusters set
      // PLATFORM_ENCRYPTION_KEY at deploy time and the credentials are
      // round-trip encrypted with the same key here as everywhere
      // else; if the key is wrong, the decrypt step downstream
      // surfaces a clearer error than the gate did. The earlier
      // strict-gate version of this code threw ENCRYPTION_KEY_MISSING
      // 500s on staging even though staging's existing snapshot
      // Secret was already populated correctly — the setter never
      // got the chance to run.
      const encryptionKey =
        (cfg.PLATFORM_ENCRYPTION_KEY as string | undefined)
        ?? process.env.PLATFORM_ENCRYPTION_KEY
        ?? '0'.repeat(64); /* Dev-only fallback — production requires PLATFORM_ENCRYPTION_KEY env var */
      app.log.warn({ userId, backupStoreId: parsed.data.backupStoreId }, 'mail-admin: snapshot backup target update requested');
      try {
        const result = await updateMailSnapshotBackupTarget(parsed.data, app.db, {
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        }, encryptionKey);
        app.log.warn({ userId, backupStoreId: parsed.data.backupStoreId }, 'mail-admin: snapshot backup target updated');
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: snapshot backup target update failed');
        throw new ApiError(
          'SNAPSHOT_BACKUP_TARGET_UPDATE_FAILED',
          'Snapshot backup target update failed — see server logs',
          500,
        );
      }
    },
  );

  // ─── Internal: snapshot last-run stats (called by upload sidecar) ─
  // Secured by service-account token — not gated by the user RBAC
  // middleware but by checking the Authorization header against the
  // platform SA token in the environment.
  app.post(
    '/internal/mail/snapshot-last-run',
    {
      // The mailAdminRoutes plugin attaches authenticate + requireRole
      // onRequest hooks plugin-wide. The /internal/* endpoint
      // authenticates via the PLATFORM_INTERNAL_SECRET bearer token
      // (compared inside the handler), NOT via the user JWT — so the
      // global hooks must skip this route. Without skipAuth=true,
      // authenticate fires first, sees our internal token, fails JWT
      // verification, and the handler's token check never runs.
      config: { skipAuth: true, rateLimit: false },
    },
    async (req: { body: unknown; headers: Record<string, string | string[] | undefined> }) => {
      // Accepts either env-var name (PLATFORM_INTERNAL_SECRET preferred) and
      // fails closed when neither is set — see assertInternalBearer.
      assertInternalBearer(req.headers);
      const body = req.body as { totalSnapshotSizeBytes?: unknown; snapshotCount?: unknown };
      const totalSnapshotSizeBytes = Number(body.totalSnapshotSizeBytes ?? 0);
      const snapshotCount = Number(body.snapshotCount ?? 0);
      if (!Number.isFinite(totalSnapshotSizeBytes) || !Number.isFinite(snapshotCount)) {
        throw new ApiError('VALIDATION_ERROR', 'totalSnapshotSizeBytes and snapshotCount must be numbers', 400);
      }
      await recordMailSnapshotLastRun(app.db, { totalSnapshotSizeBytes, snapshotCount });
      return success({ recorded: true });
    },
  );

  // ─── Internal: standby-replicate per-iteration report ───────────
  // Called by the mail-stack-standby-replicate DaemonSet on every
  // successful 5-min rsync (it also ends the node's run of failed
  // passes, see the failure route below). Stores per-node freshness data the
  // operator surface uses to render "node X: 2 min ago, 18 MB,
  // 59 files". Same auth pattern as snapshot-last-run above
  // (PLATFORM_INTERNAL_SECRET bearer).
  app.post(
    '/internal/mail/standby-replicate-report',
    INTERNAL_BEARER_ROUTE,
    async (req: { body: unknown; headers: Record<string, string | string[] | undefined> }) => {
      assertInternalBearer(req.headers);
      const body = req.body as {
        node?: unknown;
        sizeBytes?: unknown;
        fileCount?: unknown;
        durationSeconds?: unknown;
      };
      const node = typeof body.node === 'string' ? body.node.trim() : '';
      if (!node || node.length > 253) {
        throw new ApiError('VALIDATION_ERROR', 'node must be a non-empty hostname (≤253 chars)', 400);
      }
      const sizeBytes = Number(body.sizeBytes ?? 0);
      const fileCount = Number(body.fileCount ?? 0);
      const durationSeconds = Number(body.durationSeconds ?? 0);
      if (
        !Number.isFinite(sizeBytes) || sizeBytes < 0 ||
        !Number.isFinite(fileCount) || fileCount < 0 ||
        !Number.isFinite(durationSeconds) || durationSeconds < 0
      ) {
        throw new ApiError(
          'VALIDATION_ERROR',
          'sizeBytes, fileCount, durationSeconds must be non-negative numbers',
          400,
        );
      }
      const report = await recordStandbyReport(app.db, { node, sizeBytes, fileCount, durationSeconds });
      // A new standby's first complete copy: its task is done now, not on the next watch pass.
      await finishStandbyPrepareOnReport(app.db, node, report).catch((err: unknown) => {
        app.log.warn({ err, node }, 'mail-admin: finishing the standby task on its report failed (the watch retries)');
      });
      return success({ recorded: true });
    },
  );

  // A pass that leaves the standby copy as it was posts why (rsync's error,
  // a publisher that did not answer, too little disk). The standby check and
  // the panels show it beside the copy's age; the next report clears it.
  app.post(
    '/internal/mail/standby-replicate-failure',
    INTERNAL_BEARER_ROUTE,
    async (req: { body: unknown; headers: Record<string, string | string[] | undefined> }) => {
      assertInternalBearer(req.headers);
      await recordStandbyFailure(app.db, parseStandbyFailureBody(req.body));
      return success({ recorded: true });
    },
  );

  // A new standby's first copy posts its progress every 15 s
  // (standby-replicate.sh); it goes into the node's Task Center task.
  app.post(
    '/internal/mail/standby-replicate-progress',
    INTERNAL_BEARER_ROUTE,
    async (req: { body: unknown; headers: Record<string, string | string[] | undefined> }) => {
      assertInternalBearer(req.headers);
      const body = (req.body ?? {}) as { node?: unknown; bytes?: unknown; percent?: unknown };
      const node = typeof body.node === 'string' ? body.node.trim() : '';
      if (!node || node.length > 253) {
        throw new ApiError('VALIDATION_ERROR', 'node must be a non-empty hostname (≤253 chars)', 400);
      }
      // Numbers only: Number(null), Number('') and Number(true) would pass as 0 or 1.
      const bytes = typeof body.bytes === 'number' ? body.bytes : NaN;
      const percent = typeof body.percent === 'number' ? body.percent : NaN;
      if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(percent) || percent < 0 || percent > 100) {
        throw new ApiError('VALIDATION_ERROR', 'bytes must be a non-negative number and percent 0–100', 400);
      }
      const tasksUpdated = await recordStandbyCopyProgress(app.db, node, { bytes, percent });
      return success({ recorded: true, tasksUpdated });
    },
  );

  // ─── Admin: read standby-replicate per-node freshness ────────────
  app.get(
    '/admin/mail/standby-reports',
    { preHandler: requireRole('super_admin', 'admin') },
    async () => {
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const view = await getCurrentStandbyReports(app.db, {
        listNodes: async () => ((await createK8sClients(kubeconfigPath).core.listNode()) as { items?: [] }).items ?? [],
        listCopierPods: async () => ((await createK8sClients(kubeconfigPath).core.listNamespacedPod({
          namespace: 'mail', labelSelector: STANDBY_REPLICATOR_SELECTOR,
        })) as { items?: [] }).items ?? [],
      });
      // Each first copy's task, for the page's "View progress", and how far its copy is.
      const taskOf = await standbyPrepareTasksFor(app.db, view.preparing)
        .catch(() => new Map<string, { taskId: string; copyPercent?: number }>());
      return success({
        ...view,
        preparing: view.preparing.map((p) => ({ ...p, ...(taskOf.get(p.node) ?? {}) })),
      });
    },
  );

  // ─── Snapshot restic password rotation ───────────────────────────
  // DELETE the stalwart-snapshot-restic-password Secret so the next
  // backup-target update generates a fresh random password. Operators
  // must `restic rekey` any existing repos before the next backup run.
  app.post(
    '/admin/mail/snapshot-backup-target/rotate-password',
    { preHandler: requireRole('super_admin') },
    async (req: { user?: { sub?: string } }) => {
      const cfg = app.config as Record<string, unknown>;
      const userId = req.user?.sub ?? 'unknown';
      app.log.warn({ userId }, 'mail-admin: restic password rotation requested');
      try {
        const result = await rotateResticPassword({
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        });
        app.log.warn({ userId }, 'mail-admin: restic password rotated — operator must rekey existing repos');
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: restic password rotation failed');
        throw new ApiError(
          'RESTIC_PASSWORD_ROTATION_FAILED',
          'Restic password rotation failed — see server logs',
          500,
        );
      }
    },
  );

  // ─── Mail failover readiness ──────────────────────────────────────
  //
  // Powers the "mail failover is not configured" banner added after the
  // node-outage drill, where staging sat in HA mode with
  // auto-failover OFF and no secondary/tertiary set. `dr-watcher` returns
  // immediately when auto-failover is off — it does not even mark the state
  // degraded — so a mail-node death produced no alert and no action at all.
  //
  // Enabling failover stays a DELIBERATE OPERATOR DECISION (it can destroy
  // and recreate the mail PVC), so this endpoint only ever WARNS. It never
  // changes configuration.
  //
  // Role is admin+super_admin rather than super_admin-only: the banner
  // renders for every admin, and a 403 on every page poll would be noise.
  app.get(
    '/admin/mail/failover-readiness',
    { preHandler: requireRole('super_admin', 'admin') },
    async () => {
      const { systemSettings, platformStoragePolicy } = await import('../../db/schema.js');
      const { eq } = await import('drizzle-orm');
      const [settings] = await app.db
        .select({
          autoFailoverEnabled: systemSettings.mailAutoFailoverEnabled,
          secondaryNode: systemSettings.mailSecondaryNode,
          tertiaryNode: systemSettings.mailTertiaryNode,
          primaryNode: systemSettings.mailPrimaryNode,
          activeNode: systemSettings.mailActiveNode,
        })
        .from(systemSettings)
        .where(eq(systemSettings.id, 'system'));

      const [policy] = await app.db
        .select({ systemTier: platformStoragePolicy.systemTier })
        .from(platformStoragePolicy);

      const systemTier = (policy?.systemTier as 'local' | 'ha' | undefined) ?? 'local';
      const autoFailoverEnabled = settings?.autoFailoverEnabled ?? false;
      const candidates = [settings?.secondaryNode, settings?.tertiaryNode]
        .filter((n): n is string => !!n);

      // Only warn in HA mode: a single-server cluster has nowhere to fail
      // over TO, so nagging about it would be pure noise.
      const reasons: string[] = [];
      if (systemTier === 'ha') {
        if (!autoFailoverEnabled) reasons.push('automatic failover is disabled');
        if (candidates.length === 0) {
          reasons.push('no secondary or tertiary node is configured');
        } else {
          // Configured is not enough: a cordoned or NotReady target cannot
          // take the stack (production — the only target was
          // cordoned for a drain and nothing said so until mail was down).
          const { usableFailoverTargets } = await import('./failover-targets.js');
          const cfg = app.config as Record<string, unknown>;
          const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
          try {
            const nodes = await createK8sClients(cfg.KUBECONFIG_PATH as string | undefined).core.listNode();
            const activeNode = settings?.activeNode ?? settings?.primaryNode ?? null;
            const { usable, skipped } = usableFailoverTargets(candidates, activeNode, nodes.items ?? []);
            if (usable.length === 0) {
              reasons.push(`no failover node can take mail right now: ${skipped.join(', ') || 'only the node mail runs on is configured'}`);
            }
          } catch (err) {
            app.log.warn({ err: (err as Error).message }, 'mail failover-readiness: node list failed; target check skipped');
          }
        }
      }

      return success({
        systemTier,
        autoFailoverEnabled,
        primaryNode: settings?.primaryNode ?? null,
        secondaryNode: settings?.secondaryNode ?? null,
        tertiaryNode: settings?.tertiaryNode ?? null,
        activeNode: settings?.activeNode ?? null,
        candidateCount: candidates.length,
        /** True when the platform is in HA mode but mail cannot fail over. */
        shouldWarn: reasons.length > 0,
        reasons,
      });
    },
  );

  // ─── Mail placement policy ────────────────────────────────────────
  // GET reads primary/secondary/tertiary node assignment + DR state.
  // PATCH updates the assignment (validates nodes exist in cluster).
  app.get(
    '/admin/mail/placement',
    { preHandler: requireRole('super_admin') },
    async () => {
      const cfg = app.config as Record<string, unknown>;
      try {
        const result = await getMailPlacement(app.db, {
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err }, 'mail-admin: placement read failed');
        throw new ApiError(
          'MAIL_PLACEMENT_READ_FAILED',
          'Could not read mail placement policy — see server logs',
          503,
        );
      }
    },
  );

  app.patch(
    '/admin/mail/placement',
    { preHandler: requireRole('super_admin') },
    async (req: { body: unknown; user?: { sub?: string } }) => {
      const cfg = app.config as Record<string, unknown>;
      const userId = req.user?.sub ?? 'unknown';
      const parsed = mailPlacementUpdateRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')}: ${i.message}`).join(', '),
          400,
        );
      }
      app.log.warn(
        { userId, primaryNode: parsed.data.primaryNode, secondaryNode: parsed.data.secondaryNode },
        'mail-admin: placement update requested',
      );
      try {
        const { newStandbys } = await updateMailPlacement(parsed.data, app.db, {
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        });
        app.log.warn({ userId, newStandbys: newStandbys.map((s) => s.node) }, 'mail-admin: placement updated');
        // Each new standby copies the whole store first: a task the save opens.
        const standbyTasks = await enrollStandbyPrepareTasks(app.db, newStandbys, { userId: req.user?.sub ?? null }, app.log)
          .catch(() => []);
        return success({ updated: true, standbyTasks });
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: placement update failed');
        throw new ApiError(
          'MAIL_PLACEMENT_UPDATE_FAILED',
          'Mail placement update failed — see server logs',
          500,
        );
      }
    },
  );

  // ─── Mail failover / failback / migrate (Phase 5) ────────────────
  // POST /admin/mail/failover — pick secondary/tertiary node + start migration.
  // POST /admin/mail/failback — migrate back to primary node.
  // POST /admin/mail/migrate  — migrate to an explicit targetNode.
  // GET  /admin/mail/migrate/:runId — poll migration status.
  app.post(
    '/admin/mail/failover',
    { preHandler: requireRole('super_admin') },
    async (req: { body: unknown; user?: { sub?: string } }) => {
      const cfg = app.config as Record<string, unknown>;
      const userId = req.user?.sub ?? 'unknown';
      const parsed = mailFailoverRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')}: ${i.message}`).join(', '),
          400,
        );
      }
      app.log.warn({ userId }, 'mail-admin: manual failover requested');
      try {
        const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
        const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
        const k8s = createK8sClients(kubeconfigPath);
        // Operator may pin a specific target; otherwise resolve from placement policy.
        const intent = parsed.data.targetNode
          ? ({ kind: 'explicit', targetNode: parsed.data.targetNode } as const)
          : ({ kind: 'failover' } as const);
        const result = await startMailMigration(intent, { ...k8s, db: app.db, kubeconfigPath, userId: req.user?.sub ?? null });
        app.log.warn({ userId, runId: result.runId }, 'mail-admin: failover migration started');
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: failover failed');
        throw new ApiError('MAIL_FAILOVER_FAILED', 'Mail failover failed — see server logs', 500);
      }
    },
  );

  app.post(
    '/admin/mail/failback',
    { preHandler: requireRole('super_admin') },
    async (req: { body: unknown; user?: { sub?: string } }) => {
      const cfg = app.config as Record<string, unknown>;
      const userId = req.user?.sub ?? 'unknown';
      const parsed = mailFailbackRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')}: ${i.message}`).join(', '),
          400,
        );
      }
      app.log.warn({ userId }, 'mail-admin: manual failback requested');
      try {
        const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
        const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
        const k8s = createK8sClients(kubeconfigPath);
        const result = await startMailMigration(
          { kind: 'failback' },
          { ...k8s, db: app.db, kubeconfigPath, userId: req.user?.sub ?? null },
        );
        app.log.warn({ userId, runId: result.runId }, 'mail-admin: failback migration started');
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: failback failed');
        throw new ApiError('MAIL_FAILBACK_FAILED', 'Mail failback failed — see server logs', 500);
      }
    },
  );

  app.post(
    '/admin/mail/migrate',
    { preHandler: requireRole('super_admin') },
    async (req: { body: unknown; user?: { sub?: string } }) => {
      const cfg = app.config as Record<string, unknown>;
      const userId = req.user?.sub ?? 'unknown';
      const parsed = mailMigrationStartRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')}: ${i.message}`).join(', '),
          400,
        );
      }
      app.log.warn({ userId, targetNode: parsed.data.targetNode }, 'mail-admin: migrate requested');
      try {
        const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
        const { createK8sClients } = await import('../../modules/k8s-provisioner/k8s-client.js');
        const k8s = createK8sClients(kubeconfigPath);
        const result = await startMailMigration(
          { kind: 'explicit', targetNode: parsed.data.targetNode, newGiB: parsed.data.newGiB },
          { ...k8s, db: app.db, kubeconfigPath, userId: req.user?.sub ?? null },
        );
        app.log.warn({ userId, runId: result.runId, targetNode: parsed.data.targetNode }, 'mail-admin: migration started');
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: migrate failed');
        throw new ApiError('MAIL_MIGRATE_FAILED', 'Mail migration failed to start — see server logs', 500);
      }
    },
  );

  app.get(
    '/admin/mail/migrate/:runId',
    { preHandler: requireRole('super_admin') },
    async (req: { params: unknown }) => {
      const params = req.params as { runId?: string };
      const runId = params.runId ?? '';
      if (!/^[0-9a-f-]{36}$/.test(runId)) {
        throw new ApiError('VALIDATION_ERROR', 'runId must be a UUID', 400);
      }
      try {
        const result = await getMailMigrationStatus(runId, { db: app.db });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err, runId }, 'mail-admin: migrate status read failed');
        throw new ApiError('MAIL_MIGRATE_STATUS_FAILED', 'Could not read migration status — see server logs', 503);
      }
    },
  );

  // ─── Mail recovery ────────────────────────────────────────────────
  // GET  /admin/mail/recovery-status — drives the "Recover Mail" button
  //                                    visibility on the placement card.
  // POST /admin/mail/recover         — operator-triggered recovery to
  //                                    an explicit target node.
  app.get(
    '/admin/mail/recovery-status',
    { preHandler: requireRole('super_admin') },
    async () => {
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const cfg = app.config as Record<string, unknown>;
      const k8s = createK8sClients(cfg.KUBECONFIG_PATH as string | undefined);
      try {
        const status = await getMailRecoveryStatus({ db: app.db, core: k8s.core });
        return success({ status });
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err }, 'mail-admin: recovery-status failed');
        throw new ApiError('MAIL_RECOVERY_STATUS_FAILED', 'Could not read mail recovery status', 500);
      }
    },
  );

  app.post(
    '/admin/mail/recover',
    { preHandler: requireRole('super_admin') },
    async (req: { body: unknown; user?: { sub?: string } }) => {
      const { mailRecoverRequestSchema } = await import('@insula/api-contracts');
      const parsed = mailRecoverRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'invalid recover body', 400);
      }
      if (parsed.data.confirmTargetNode !== parsed.data.targetNode) {
        throw new ApiError('CONFIRM_MISMATCH', `confirmTargetNode must match targetNode (${parsed.data.targetNode})`, 400);
      }
      const userId = req.user?.sub ?? 'unknown';
      app.log.warn(
        { userId, targetNode: parsed.data.targetNode },
        'mail-admin: operator-triggered RECOVERY (destructive — accepts that data not in standby/restic is lost)',
      );

      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const cfg = app.config as Record<string, unknown>;
      const k8s = createK8sClients(cfg.KUBECONFIG_PATH as string | undefined);
      try {
        const result = await startMailRecover(parsed.data.targetNode, {
          db: app.db,
          core: k8s.core,
          apps: k8s.apps,
          batch: k8s.batch,
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
          userId: req.user?.sub ?? null,
        });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: recovery start failed');
        throw new ApiError('MAIL_RECOVERY_FAILED', 'Could not start mail recovery — see server logs', 500);
      }
    },
  );

  // POST /admin/mail/migrate/:runId/cancel — operator abort. Marks the
  // cancel_requested flag; the state machine bails at its next checkpoint
  // (within ~1 step). For long in-flight K8s waits, the cancel takes
  // effect when the wait completes/times out (worst case ~10 min per
  // deployment). See migration.ts:cancelMailMigration JSDoc for limits.
  app.post(
    '/admin/mail/migrate/:runId/cancel',
    { preHandler: requireRole('super_admin') },
    async (req: { params: unknown; user?: { sub?: string } }) => {
      const params = req.params as { runId?: string };
      const runId = params.runId ?? '';
      if (!/^[0-9a-f-]{36}$/.test(runId)) {
        throw new ApiError('VALIDATION_ERROR', 'runId must be a UUID', 400);
      }
      const userId = req.user?.sub ?? 'unknown';
      app.log.warn({ userId, runId }, 'mail-admin: operator-triggered migration cancel');
      try {
        const result = await cancelMailMigration(runId, { db: app.db });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId, runId }, 'mail-admin: migrate cancel failed');
        throw new ApiError('MAIL_MIGRATE_CANCEL_FAILED', 'Could not cancel migration — see server logs', 500);
      }
    },
  );

  // ─── Mail offsite backups (restic snapshots) ──────────────────────
  // GET  /admin/mail/backups                  — list snapshots from restic
  // POST /admin/mail/backups/:id/restore      — restore selected snapshot
  app.get(
    '/admin/mail/backups',
    { preHandler: requireRole('super_admin') },
    async () => {
      const { listMailBackups } = await import('./backups.js');
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const cfg = app.config as Record<string, unknown>;
      const k8s = createK8sClients(cfg.KUBECONFIG_PATH as string | undefined);
      try {
        const result = await listMailBackups({
          db: app.db,
          core: k8s.core,
          batch: k8s.batch,
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err }, 'mail-admin: backup list failed');
        throw new ApiError('MAIL_BACKUP_LIST_FAILED', 'Could not list mail backups — see server logs', 500);
      }
    },
  );

  // POST /admin/mail/backups/unlock — clear stale restic locks.
  //
  // A lock left behind by a killed pod never expires on its own, and until this
  // existed the only way to clear one was kubectl plus a hand-built Job. DEV
  // stayed wedged for 3 days 17 hours partly for want of this control.
  // Registered BEFORE the :shortId route so 'unlock' is not read as a snapshot
  // id.
  app.post(
    '/admin/mail/backups/unlock',
    { preHandler: requireRole('super_admin') },
    async (req: { user?: { sub?: string } }) => {
      const { unlockMailResticRepo } = await import('./backups.js');
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const cfg = app.config as Record<string, unknown>;
      const k8s = createK8sClients(cfg.KUBECONFIG_PATH as string | undefined);
      const userId = req.user?.sub ?? 'unknown';
      app.log.warn({ userId }, 'mail-admin: operator-triggered restic unlock');
      try {
        const result = await unlockMailResticRepo({ core: k8s.core, batch: k8s.batch });
        app.log.warn(
          { userId, locksBefore: result.locksBefore, locksAfter: result.locksAfter, removed: result.removed },
          'mail-admin: restic unlock completed',
        );
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId }, 'mail-admin: restic unlock failed');
        throw new ApiError('MAIL_BACKUP_UNLOCK_FAILED', 'Could not clear restic locks — see server logs', 500);
      }
    },
  );

  app.post(
    '/admin/mail/backups/:shortId/restore',
    { preHandler: requireRole('super_admin') },
    async (req: { params: unknown; body: unknown; user?: { sub?: string } }) => {
      const { mailBackupRestoreRequestSchema } = await import('@insula/api-contracts');
      const params = req.params as { shortId?: string };
      const shortId = params.shortId ?? '';
      if (!/^[0-9a-f]{8,64}$/.test(shortId)) {
        throw new ApiError('VALIDATION_ERROR', 'shortId must be 8-64 hex chars', 400);
      }
      const parsed = mailBackupRestoreRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'invalid restore body', 400);
      }
      if (parsed.data.confirmShortId !== shortId) {
        throw new ApiError(
          'CONFIRM_MISMATCH',
          `confirmShortId must match the snapshot's shortId (${shortId})`,
          400,
        );
      }
      const userId = req.user?.sub ?? 'unknown';
      app.log.warn(
        { userId, shortId, targetNode: parsed.data.targetNode },
        'mail-admin: operator-triggered backup restore (destructive)',
      );

      const { startMailBackupRestore } = await import('./backups.js');
      const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
      const cfg = app.config as Record<string, unknown>;
      const k8s = createK8sClients(cfg.KUBECONFIG_PATH as string | undefined);
      try {
        const result = await startMailBackupRestore({
          db: app.db,
          core: k8s.core,
          batch: k8s.batch,
          apps: k8s.apps,
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
          shortId,
          targetNode: parsed.data.targetNode,
          userId: req.user?.sub ?? null,
        });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.error({ err, userId, shortId }, 'mail-admin: backup restore start failed');
        throw new ApiError('MAIL_BACKUP_RESTORE_FAILED', 'Could not start backup restore — see server logs', 500);
      }
    },
  );

  // ─── Mail port exposure mode ──────────────────────────────────────
  // GET reads current mode + haproxy DaemonSet status.
  // PATCH toggles between thisNodeOnly and allServerNodes.
  app.get(
    '/admin/mail/port-exposure',
    { preHandler: requireRole('super_admin') },
    async () => {
      const cfg = app.config as Record<string, unknown>;
      try {
        const result = await getMailPortExposure(app.db, {
          kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
        });
        return success(result);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        app.log.warn({ err }, 'mail-admin: port-exposure read failed');
        throw new ApiError(
          'MAIL_PORT_EXPOSURE_READ_FAILED',
          'Could not read mail port exposure mode — see server logs',
          503,
        );
      }
    },
  );

  app.patch(
    '/admin/mail/port-exposure',
    { preHandler: requireRole('super_admin') },
    async (req: { body: unknown; user?: { sub?: string } }) => {
      const cfg = app.config as Record<string, unknown>;
      const userId = req.user?.sub ?? 'unknown';
      const parsed = mailPortExposureUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')}: ${i.message}`).join(', '),
          400,
        );
      }
      app.log.warn({ userId, mode: parsed.data.mode }, 'mail-admin: port-exposure mode change requested');

      // Pre-flight validation: refuse the switch BEFORE any
      // cluster mutation when the target mode would be incoherent with
      // current placement (e.g. assignedMailNodes target but active node
      // not in the assigned set). Returns a clean 400 instead of a
      // half-applied state + the operator finding out via outage.
      const { validateModeSwitchAgainstDb } = await import('./port-exposure.js');
      const validationError = await validateModeSwitchAgainstDb(
        parsed.data.mode,
        app.db,
        cfg.KUBECONFIG_PATH as string | undefined,
      );
      if (validationError) {
        throw new ApiError('MAIL_PORT_EXPOSURE_MODE_REFUSED', validationError, 400);
      }

      // Task-center wiring: port-exposure flip takes 30-60s
      // (Stalwart Deployment roll + haproxy DS create/delete + rollout
      // wait). Run the work in the background while we return an
      // immediate response with the taskId — the operator's progress
      // modal polls the task row + chip surfaces it.
      const { start: startTask, progress: progressTask, finish: finishTask } =
        await import('../tasks/service.js');
      const { toSafeText } = await import('@insula/api-contracts');

      if (!req.user?.sub) {
        // Service-account caller (no user_id) — fall through to the
        // synchronous path so the response is a clean 204 instead of
        // a chip-track that nobody will see.
        try {
          await updateMailPortExposure(parsed.data, app.db, {
            kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined,
          });
          return success({ updated: true, taskId: null });
        } catch (err) {
          if (err instanceof ApiError) throw err;
          app.log.error({ err, userId }, 'mail-admin: port-exposure update failed');
          throw new ApiError(
            'MAIL_PORT_EXPOSURE_UPDATE_FAILED',
            'Mail port exposure update failed — see server logs',
            500,
          );
        }
      }

      const targetLabel = (() => {
        switch (parsed.data.mode) {
          case 'activeNodeOnly':    return 'Switch mail port exposure → active node only (Stalwart hostPort)';
          case 'assignedMailNodes': return 'Switch mail port exposure → assigned mail nodes (haproxy DS on primary/secondary/tertiary)';
          case 'allServerNodes':    return 'Switch mail port exposure → all server nodes + active worker (haproxy DS)';
        }
      })();

      // Step keys + labels per mode. Sequence matches applyModeToCluster
      // . Haproxy DS lifecycle runs FIRST
      // to free port 25 on the active node before Stalwart's new pod
      // (with hostPort=25) tries to schedule there. Without this
      // ordering the scheduler hits FailedScheduling("didn't have free
      // ports") and waitForStalwartRollout deadlocks at 90s.
      const stepDef: Record<string, ReadonlyArray<{ key: string; label: string }>> = {
        activeNodeOnly: [
          { key: 'delete-haproxy-ds',            label: 'Delete haproxy DaemonSet (frees port 25 cluster-wide)' },
          { key: 'add-hostports',                label: 'Ensure Stalwart hostPorts on active node' },
          { key: 'wait-stalwart-rollout',        label: 'Wait for Stalwart rollout' },
          { key: 'reconcile-service-externalips',label: 'Clear externalIPs (Stalwart hostPort is the only listener)' },
          { key: 'db-persist',                   label: 'Persist mode to database' },
        ],
        assignedMailNodes: [
          { key: 'reconcile-haproxy-labels',     label: 'Label assigned nodes (active excluded — frees port 25 on active for Stalwart hostPort)' },
          { key: 'add-hostports',                label: 'Ensure Stalwart hostPorts on active node' },
          { key: 'wait-stalwart-rollout',        label: 'Wait for Stalwart rollout' },
          { key: 'create-haproxy-ds',            label: 'Ensure haproxy DaemonSet exists' },
          { key: 'reconcile-service-externalips',label: 'Reconcile externalIPs to haproxy nodes (active excluded — hairpin avoidance)' },
          { key: 'db-persist',                   label: 'Persist mode to database' },
        ],
        allServerNodes: [
          { key: 'reconcile-haproxy-labels',     label: 'Label server-role nodes (active excluded — frees port 25 on active for Stalwart hostPort)' },
          { key: 'add-hostports',                label: 'Ensure Stalwart hostPorts on active node' },
          { key: 'wait-stalwart-rollout',        label: 'Wait for Stalwart rollout' },
          { key: 'create-haproxy-ds',            label: 'Ensure haproxy DaemonSet exists' },
          { key: 'reconcile-service-externalips',label: 'Reconcile externalIPs to haproxy nodes (active excluded — hairpin avoidance)' },
          { key: 'db-persist',                   label: 'Persist mode to database' },
        ],
      };
      const steps = stepDef[parsed.data.mode]!;
      const stepIndex: Record<string, number> = Object.fromEntries(steps.map((s, i) => [s.key, i]));
      const stepLabels: Record<string, string> = Object.fromEntries(steps.map((s) => [s.key, s.label]));

      const started = await startTask(app.db, {
        kind: 'mail.port-exposure',
        scope: 'admin',
        userId: req.user.sub,
        label: toSafeText(targetLabel),
        target: {
          type: 'modal',
          modal: 'mail-operation',
          modalProps: {},
        },
        progressPct: 0,
        progressText: toSafeText('Starting port-exposure flip'),
        details: {
          mode: parsed.data.mode,
          steps: steps.map((s) => ({ name: s.label, state: 'pending' })),
        },
      });
      const taskId = started.id;

      // Background execution: the response below returns immediately
      // with the taskId; this promise runs to completion (or failure)
      // independently and updates the task row as it goes.
      // The task row stays "running" only while this replica holds its liveness
      // lease — the orphan reaper fails it once the lease runs out (task-liveness.ts).
      void withMailTaskLiveness(app.db, [taskId], async () => {
        const stepNames = steps.map((s) => s.key);
        const stepStates: Record<string, 'pending' | 'running' | 'done' | 'failed'> = {};
        for (const k of stepNames) stepStates[k] = 'pending';

        try {
          await updateMailPortExposure(
            parsed.data,
            app.db,
            { kubeconfigPath: cfg.KUBECONFIG_PATH as string | undefined },
            async (event) => {
              // Mark previous step done, current step running.
              const idx = stepIndex[event.stepKey];
              if (idx !== undefined && stepNames[idx]) {
                // Steps before idx → done; idx → running; after → pending.
                for (let i = 0; i < stepNames.length; i++) {
                  stepStates[stepNames[i]] =
                    i < idx ? 'done'
                    : i === idx ? 'running'
                    : 'pending';
                }
              }
              const steps = stepNames.map((k) => ({
                name: stepLabels[k] ?? k,
                state: stepStates[k],
              }));
              await progressTask(app.db, taskId, {
                pct: event.pct,
                text: toSafeText(event.text),
                detailsPatch: { steps },
              });
            },
          );
          // Mark every step done on success.
          const finalSteps = stepNames.map((k) => ({
            name: stepLabels[k] ?? k,
            state: 'done' as const,
          }));
          await finishTask(app.db, taskId, {
            status: 'succeeded',
            text: toSafeText(`Port exposure is now ${parsed.data.mode}`),
            detailsPatch: { steps: finalSteps },
          });
          app.log.warn({ userId, mode: parsed.data.mode }, 'mail-admin: port-exposure mode updated');
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          // Mark the currently-running step as failed.
          const failedSteps = stepNames.map((k) => ({
            name: stepLabels[k] ?? k,
            state:
              stepStates[k] === 'running' ? 'failed' as const
              : stepStates[k] === 'done' ? 'done' as const
              : 'pending' as const,
          }));
          try {
            await finishTask(app.db, taskId, {
              status: 'failed',
              error: errMsg,
              detailsPatch: { steps: failedSteps },
            });
          } catch (taskErr) {
            app.log.warn(
              { err: taskErr instanceof Error ? taskErr.message : String(taskErr) },
              'mail-admin: task-finish (port-exposure failure) write failed',
            );
          }
          app.log.error({ err, userId }, 'mail-admin: port-exposure update failed');
        }
      }, { warn: (...a: unknown[]) => app.log.warn(a.map(String).join(' ')) });

      // Synchronous response — the work is now running in the background.
      return success({ updated: true, taskId });
    },
  );

  // ── Mailbox backup engine selector + worker cap ────────────────────────
  // Reads/writes platform_settings.mailbox_backup_engine + .mailbox_backup_max_concurrent.
  // See backend/src/modules/tenant-bundles/mailbox-backup-engine.ts for
  // the read-side defaults (IMAP recommended).
  app.get(
    '/admin/mailbox-backup-settings',
    { preHandler: requireRole('super_admin', 'admin') },
    async () => success(await getMailboxBackupSettingsView(app.db)),
  );

  app.patch(
    '/admin/mailbox-backup-settings',
    { preHandler: requireRole('super_admin') },
    async (req: { body: unknown; user?: { sub?: string } }) => {
      const parsed = mailboxBackupSettingsUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(
          'VALIDATION_ERROR',
          parsed.error.issues
            .map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')}: ${i.message}`)
            .join(', '),
          400,
        );
      }
      app.log.warn(
        { userId: req.user?.sub ?? 'unknown', patch: parsed.data },
        'mail-admin: mailbox-backup-settings updated',
      );
      return success(await setMailboxBackupSettings(app.db, parsed.data));
    },
  );

  // ── Stalwart silent-data-loss guard endpoint ────────────────────────
  //
  // read by the Stalwart Deployment's protect-from-silent-
  // data-loss init container BEFORE the restore-state container runs.
  // Returns counts of platform-DB rows that reference Stalwart-side IDs.
  // If counts > 0 AND the PVC is empty AND no operator override
  // annotation is set, the init container refuses to fresh-start
  // (CrashLoopBackOff) — preventing the silent-loss class the
  // + dev incidents both hit.
  //
  // Anonymous (no bearer token) — the response carries no sensitive
  // data (just integer counts) and the endpoint is reachable only from
  // inside the cluster: platform-api's Service is ClusterIP, and both
  // panel nginx templates refuse `/api/v1/internal/*` at the edge (M6),
  // so the only callers are in-cluster components (here, the Stalwart
  // init container) that hit the Service directly. A future hardening
  // pass could move this behind mTLS, but the network boundary is
  // sufficient for the threat model (operator-action-only failures).
  app.get(
    '/internal/mail/stalwart-data-expectation',
    // Deliberately NOT rateLimit:false — unlike its siblings this route is
    // anonymous (see the reasoning above), so it keeps a bound. The bound is
    // generous relative to its real caller: one Stalwart init container per
    // pod start, which polls a handful of times before giving up. 60/min
    // leaves room for a restart storm without leaving an unauthenticated
    // endpoint completely unthrottled.
    { config: { skipAuth: true, rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async () => {
      const { mailboxes, emailDomains } = await import('../../db/schema.js');
      const { sql, isNotNull } = await import('drizzle-orm');
      // drizzle's PG adapter returns { rows: [...], rowCount, ... } — not
      // a bare array. Destructure via .rows; raw destructure fails with
      // "intermediate value is not iterable" (caught live on staging
      // ).
      const mRes = await app.db.execute(sql`
        SELECT COUNT(*)::int AS c FROM ${mailboxes} WHERE ${isNotNull(mailboxes.stalwartPrincipalId)}
      `) as { rows?: Array<{ c: number }> };
      const dRes = await app.db.execute(sql`
        SELECT COUNT(*)::int AS c FROM ${emailDomains} WHERE ${isNotNull(emailDomains.stalwartDomainId)}
      `) as { rows?: Array<{ c: number }> };
      return {
        expectedPrincipals: Number(mRes.rows?.[0]?.c ?? 0),
        expectedDomains: Number(dRes.rows?.[0]?.c ?? 0),
      };
    },
  );
}
