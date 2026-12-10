import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import fastifyCors from '@fastify/cors';
import fastifyCompress from '@fastify/compress';
import fastifyMultipart from '@fastify/multipart';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';
import { errorHandler } from './middleware/error-handler.js';
import { COMPRESS_OPTIONS } from './plugins/compress-options.js';
import { registerAuditHook } from './middleware/audit.js';
import { registerRateLimit } from './middleware/rate-limit.js';
import { getSettings as getSystemSettings } from './modules/system-settings/service.js';

/**
 * Resolve the effective API rate limit (req/min) from, in priority order:
 * (1) the system_settings row set via the admin panel, (2) the API_RATE_LIMIT
 * env var, (3) the built-in default. Read once at startup — the rate-limit
 * plugin wraps all routes and can't be re-registered, so changing the DB
 * value requires a platform-api restart. The System Settings UI surfaces
 * this.
 */
async function resolveRateLimitMax(db: Database): Promise<number> {
  try {
    const s = await getSystemSettings(db);
    if (typeof s.apiRateLimit === 'number' && s.apiRateLimit > 0) return s.apiRateLimit;
  } catch {
    // Table not yet migrated or DB unreachable — fall through
  }
  const envVal = process.env.API_RATE_LIMIT ? parseInt(process.env.API_RATE_LIMIT, 10) : NaN;
  return Number.isFinite(envVal) && envVal > 0 ? envVal : 100;
}
import { registerAuth, authenticate, requireRole } from './middleware/auth.js';
import { createCacheMiddleware, cacheOnSendHook } from './middleware/cache.js';
import { tenantRoutes } from './modules/tenants/routes.js';
import { domainRoutes } from './modules/domains/routes.js';
import { subscriptionRoutes } from './modules/subscriptions/routes.js';
import { bandwidthRoutes } from './modules/bandwidth/routes.js';
import { trafficRoutes } from './modules/traffic/routes.js';
import { metricsRoutes } from './modules/metrics/routes.js';
import { cronJobRoutes } from './modules/cron-jobs/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { handoffRoutes } from './modules/auth/handoff-routes.js';
import { passkeyRoutes } from './modules/auth/passkey-routes.js';
import { stepUpRoutes } from './modules/auth/step-up-routes.js';
import { totpRoutes } from './modules/auth/totp-routes.js';
import { planRoutes } from './modules/plans/routes.js';
import { regionRoutes } from './modules/regions/routes.js';
import { catalogRoutes } from './modules/catalog/routes.js';
import { deploymentRoutes } from './modules/deployments/routes.js';
import { customDeploymentRoutes, customDeploymentAdminRoutes } from './modules/custom-deployments/routes.js';
import { appPreviewSessionRoutes, appPreviewProxyRoutes } from './modules/app-preview/routes.js';
import { dashboardRoutes } from './modules/dashboard/routes.js';
import { auditLogRoutes } from './modules/audit-logs/routes.js';
import { storageSettingsRoutes } from './modules/storage-settings/routes.js';
import { storageRoutes } from './modules/storage/routes.js';
import { dnsRecordRoutes } from './modules/dns-records/routes.js';
import { hostingSettingsRoutes } from './modules/hosting-settings/routes.js';
import { protectedDirectoryRoutes } from './modules/protected-directories/routes.js';
import { sshKeyRoutes } from './modules/ssh-keys/routes.js';
import { sftpUserRoutes } from './modules/sftp-users/routes.js';
import { sftpInternalRoutes } from './modules/sftp-users/internal-routes.js';
import { privateWorkerRoutes } from './modules/private-workers/routes.js';
import { privateWorkerInternalRoutes } from './modules/private-workers/internal-routes.js';
import { privateWorkerAdminRoutes } from './modules/private-workers/admin-routes.js';
import { resourceQuotaRoutes } from './modules/resource-quotas/routes.js';
import { cpuMigrationRoutes } from './modules/cpu-migration/routes.js';
import { oidcRoutes } from './modules/oidc/routes.js';
import { dnsServerRoutes } from './modules/dns-servers/routes.js';
import { dnsApexDriftRoutes } from './modules/dns-apex-drift/routes.js';
import { certificateRoutes } from './modules/certificates/routes.js';
import { certDownloadRoutes } from './modules/cert-download/routes.js';
import { k8sManifestRoutes } from './modules/k8s-manifests/routes.js';
import { provisioningRoutes } from './modules/k8s-provisioner/routes.js';
import { nodeRoutes } from './modules/nodes/routes.js';
import { nodeLabelRoutes } from './modules/nodes/labels-routes.js';
import { loadBalancerRoutes } from './modules/load-balancer/routes.js';
import { tenantMigrationRoutes } from './modules/tenant-migration/routes.js';
import { clusterHealthRoutes } from './modules/cluster-health/routes.js';
import { nodeHealthRoutes } from './modules/node-health/routes.js';
import { tenantHealthRoutes } from './modules/tenant-health/routes.js';
import { monitoringRoutes } from './modules/monitoring/routes.js';
import { platformStoragePolicyRoutes } from './modules/platform-storage-policy/routes.js';
import { namespaceIntegrityRoutes } from './modules/namespace-integrity/routes.js';
import { orphanedVolumesRoutes } from './modules/orphaned-volumes/routes.js';
import { registerAllLifecycleHooks } from './modules/tenant-lifecycle/hooks/index.js';
import { tenantLifecycleRoutes } from './modules/tenant-lifecycle/routes.js';
import { systemSnapshotsRoutes } from './modules/system-snapshots/routes.js';
import { postgresRestoreRoutes } from './modules/postgres-restore/routes.js';
import { isPostgresRestoreInProgress, isPostgresRestoreInProgressClusterWide } from './modules/postgres-restore/service.js';
import { systemBackupRoutes } from './modules/system-backup/routes.js';
import { systemBackupDownloadRoutes } from './modules/system-backup/download-route.js';
import { systemBackupPgDumpRoutes } from './modules/system-backup/pg-dump-routes.js';
import { systemBackupWalArchiveRoutes } from './modules/system-backup/wal-archive-routes.js';
import { systemPvcRoutes } from './modules/system-backup/system-pvc-routes.js';
import { clusterNetworkRoutes } from './modules/cluster-network/routes.js';
import { buildSecurityHardeningRoutes } from './modules/security-hardening/routes.js';
import { buildClusterTrustedProxiesRoutes } from './modules/cluster-trusted-proxies/routes.js';
import { fileManagerRoutes } from './modules/file-manager/routes.js';
import { tenantSnapshotsRoutes } from './modules/tenant-snapshots/routes.js';
import { storageLifecycleRoutes } from './modules/storage-lifecycle/routes.js';
import { backupRcloneShimRoutes } from './modules/backup-rclone-shim/routes.js';
import { walArchiveHealthRoutes } from './modules/wal-archive-health/routes.js';
import { backupSchedulesRoutes } from './modules/backup-schedules/routes.js';
import { backupsOverviewRoutes } from './modules/backups-overview/routes.js';
import { notificationRoutes } from './modules/notifications/routes.js';
import { notificationAdminRoutes } from './modules/notifications/routes-admin.js';
import { notificationUserRoutes } from './modules/notifications/routes-tenant.js';
import { seedCategoriesIfMissing } from './modules/notifications/categories/service.js';
import { seedTemplatesIfMissing } from './modules/notifications/templates/seed-loader.js';
import { ensureCommunityBlocklistDefault } from './modules/security-hardening/crowdsec.js';
import { ensureAgentSimulationDefault } from './modules/security-hardening/crowdsec-scenarios.js';
import { readTrafficDetectionEnabled } from './modules/security-hardening/traffic-detection-setting.js';
import { startNotificationRetention } from './modules/notifications/retention/scheduler.js';
import { startDigestScheduler } from './modules/notifications/digest/scheduler.js';
import { startEscalationScheduler } from './modules/notifications/escalation/scheduler.js';
import { startEmailWorker } from './modules/notifications/queue/worker.js';
import { startNtfyWorker } from './modules/notifications/queue/ntfy-worker.js';
import { stopBoss } from './modules/notifications/queue/bootstrap.js';
import { startReenqueueScheduler } from './modules/notifications/queue/scanner.js';
import { startExpiryWarningScheduler } from './modules/subscriptions/expiry-warning-scheduler.js';
import { taskCenterRoutes } from './modules/tasks/routes.js';
import { startTaskRetention } from './modules/tasks/retention.js';
import { startDataRetention } from './modules/data-retention/scheduler.js';
import { startReleasedPvJanitor } from './modules/orphaned-volumes/janitor.js';
import { backupConfigRoutes } from './modules/backup-config/routes.js';
import { backupsV2Routes } from './modules/tenant-bundles/routes.js';
import { backupsV2InternalUploadRoutes } from './modules/tenant-bundles/internal-upload-route.js';
import { backupsV2InternalDownloadRoutes } from './modules/tenant-bundles/internal-download-route.js';
import { backupsV2ClientRoutes } from './modules/tenant-bundles/tenant-routes.js';
import { databaseBackupStatusAdminRoutes, databaseBackupStatusTenantRoutes } from './modules/database-backup-status/routes.js';
import { bundleImportAdminRoutes, bundleImportTenantRoutes } from './modules/tenant-bundles/import-routes.js';
import { backupRestoreRoutes } from './modules/backup-restore/routes.js';
import { drRecoverRoutes } from './modules/dr-recover/routes.js';
import { migrationRoutes } from './modules/migration/routes.js';
import { tenantRestoreRoutes } from './modules/backup-restore/tenant-routes.js';
import { adminUserRoutes } from './modules/admin-users/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { podPruneRoutes } from './modules/pod-prune/routes.js';
import { searchRoutes } from './modules/search/routes.js';
import { cnpgBackupHealthRoutes } from './modules/cnpg-backup-health/routes.js';
import { cnpgBackupCatalogueRoutes } from './modules/cnpg-backup-catalogue/routes.js';
import { cnpgBackupNowRoutes } from './modules/cnpg-backup-now/index.js';
import { postgresBarmanRestoreRoutes } from './modules/postgres-barman-restore/routes.js';
import { exportImportRoutes } from './modules/export-import/routes.js';
import { emailDomainRoutes } from './modules/email-domains/routes.js';
import { emailDkimStatusRoutes } from './modules/email-dkim/jmap-status.js';
import { emailDkimRotateRoutes } from './modules/email-dkim/rotate-routes.js';
import { emailDkimKeysRoutes } from './modules/email-dkim/keys-routes.js';
import { mailImapsyncRoutes } from './modules/mail-imapsync/routes.js';
import { mailAdminRoutes } from './modules/mail-admin/routes.js';
import { registerMailDriftRoutes } from './modules/mail-drift/routes.js';
import { emailAutodiscoverRoutes } from './modules/email-autodiscover/routes.js';
import { emailSslStatusRoutes } from './modules/email-ssl-status/routes.js';
import { mailStatsRoutes } from './modules/mail-stats/routes.js';
import { mailboxRoutes } from './modules/mailboxes/routes.js';
import { loginPasswordRoutes } from './modules/login-passwords/routes.js';
import { emailAliasRoutes } from './modules/email-aliases/routes.js';
import { mailboxAliasRoutes } from './modules/mailbox-aliases/routes.js';
import { smtpRelayRoutes, smtpRelayTenantRoutes } from './modules/smtp-relay/routes.js';
import { mailEventsWebhookRoutes, mailUsageRoutes, mailReportRoutes } from './modules/mail-events/routes.js';
import { pleskMigrationRoutes } from './modules/plesk-migration/routes.js';
import { webmailSettingsRoutes } from './modules/webmail-settings/routes.js';
import { platformUrlsRoutes } from './modules/platform-urls/routes.js';
import { platformUpdateRoutes } from './modules/platform-updates/routes.js';
import { releaseSourceRoutes } from './modules/release-source/routes.js';
import { platformUpgradeRoutes } from './modules/platform-upgrades/routes.js';
import { sslCertRoutes } from './modules/ssl-certs/routes.js';
import { eolScannerRoutes } from './modules/eol-scanner/routes.js';
import { tlsSettingsRoutes } from './modules/tls-settings/routes.js';
import { dnsResolverRoutes } from './modules/dns-resolver/routes.js';
import { ingressRouteRoutes } from './modules/ingress-routes/routes.js';
import { wafLogRoutes } from './modules/waf-logs/routes.js';
import { wafTrustedIpRoutes } from './modules/waf-trusted-ips/routes.js';
import { ingressAuthRoutes } from './modules/ingress-auth/routes.js';
import { oidcProvidersRoutes } from './modules/ingress-auth/providers-routes.js';
import { ingressMtlsRoutes } from './modules/ingress-mtls/routes.js';
import { mtlsVerifyRoutes } from './modules/ingress-mtls/verify-route.js';
import { mtlsProvidersRoutes } from './modules/mtls-providers/routes.js';
import { zitiProvidersRoutes } from './modules/ziti-providers/routes.js';
import { zrokProvidersRoutes } from './modules/zrok-providers/routes.js';
import { deploymentNetworkAccessRoutes } from './modules/deployment-network-access/routes.js';
import { sqliteRoutes } from './modules/sqlite/routes.js';
import { flushPendingFailureChecks, startCronScheduler } from './modules/cron-jobs/scheduler.js';
import { startIdleCleanup } from './modules/file-manager/idle-cleanup.js';
import { startMetricsScheduler } from './modules/metrics/metrics-scheduler.js';
import { startMailStatsScheduler, stopMailStatsScheduler } from './modules/mail-stats/scheduler.js';
import { startApexDriftScheduler } from './modules/dns-apex-drift/scheduler.js';
import { startIngressNodeScheduler } from './modules/ingress-nodes/reconciler.js';
import { startStorageLifecycleScheduler } from './modules/storage-lifecycle/scheduler.js';
import { startRetentionScheduler } from './modules/tenant-bundles/retention.js';
// startBackupScheduleTick (legacy per-tenant scheduler) retired;
// see app.ts inline note where the wiring was removed.
// M12: DKIM rotation scheduler removed — Stalwart 0.16 manages DKIM natively
import { createPrincipalsSyncScheduler } from './modules/stalwart-jmap/principals-sync.js';
import { startImapSyncReconciler } from './modules/mail-imapsync/scheduler.js';
import { withSchedulerLease } from './shared/scheduler-lease.js';
import { MAIL_ARCHIVE_ENABLED } from './modules/mail-admin/archive-dormant.js';
import { startNodeSyncReconciler } from './modules/nodes/scheduler.js';
import { getRedis, closeRedis } from './shared/redis.js';
import { startImagePressureWatcher } from './modules/storage/image-pressure-watcher.js';
import { runDueReaps } from './modules/storage/image-reaper.js';
/** How often to sweep for eager reaps whose grace period has expired. */
const REAP_SWEEP_INTERVAL_MS = 60_000;
import { startDailyImagePrune } from './modules/storage/image-prune-scheduler.js';
import { startKubeletGcReconciler } from './modules/cluster-settings/kubelet-gc-reconciler.js';
import { startVerificationCron } from './modules/domains/verification-cron.js';
import { resolveTrustedProxyCidrs } from './config/trusted-proxy.js';
import type { Config } from './config/index.js';
import type { Database } from './db/index.js';

export interface AppDependencies {
  readonly config: Config;
  readonly db: Database;
}

declare module 'fastify' {
  interface FastifyInstance {
    db: Database;
    config: Config;
  }
}

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  // Register lifecycle hooks once per process. Order matters across
  // hooks (declared via the registry's `order` + `after` graph) but
  // the registration calls themselves are idempotent — re-importing
  // this module under hot-reload is safe.
  registerAllLifecycleHooks();

  // Notification system Phase 1: seed categories + templates at boot.
  // Both are idempotent (INSERT ... ON CONFLICT DO NOTHING) so the
  // common path is ~10ms after the first install. Failures here must
  // not block the rest of buildApp — log and continue.
  try {
    await seedCategoriesIfMissing(deps.db);
    const seeded = await seedTemplatesIfMissing(deps.db);
    if (seeded.inserted > 0 || seeded.refreshed > 0) {
      // Logged because a silent refresh is how the previous bug hid: the
      // shipped templates and the stored ones disagreed and nothing said so.
      console.info(
        `[notifications] templates seeded: ${seeded.inserted} inserted, `
        + `${seeded.refreshed} refreshed, ${seeded.operatorOwned} operator-owned (left alone)`,
      );
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[notifications] seed failed at boot:', err instanceof Error ? err.message : err);
  }

  // WAF community blocklist (CAPI): make the "off by default, opt-in" default
  // real. Flux inventories the ConfigMap but never applies it — the
  // `reconcile: disabled` annotation that protects an operator's toggle makes
  // Flux skip the object outright — so the backend owns creating it.
  // Non-fatal: a cluster without CrowdSec, or without RBAC for that namespace,
  // must still boot.
  try {
    const capi = await ensureCommunityBlocklistDefault(process.env.KUBECONFIG);
    if (capi === 'created') {
      console.info('[waf] crowdsec-capi-config created — community blocklist defaults to OFF (opt in under Security → WAF)');
    }
  } catch (err) {
    console.warn('[waf] could not ensure the community-blocklist default:', err instanceof Error ? err.message : err);
  }

  // Traffic detection: the agent's simulation list. Same division of labour as
  // the CAPI switch above and for the same reason — the ConfigMap carries
  // `reconcile: disabled` so an operator's toggle survives, which makes Flux
  // skip it during apply and never create it.
  //
  // The agent mounts this file NON-optionally, so until it exists the DaemonSet
  // sits in ContainerCreating. That is the safe direction: no agent means no
  // traffic bans, whereas starting with no simulation file would promote
  // http-crawl-non_statics to enforcing and ban search-engine crawlers from
  // every tenant site at once.
  //
  // The operator's Malicious Traffic Detection on/off (platform_settings) is
  // re-applied here: a recreated ConfigMap comes back in the saved state, not
  // the shipped default, and a toggle whose apply failed converges now. Never
  // saved (null) leaves an existing ConfigMap exactly as it is.
  //
  // The saved choice is read again right before every write (after the
  // ConfigMap read), never captured once at boot: during a rolling deploy an
  // operator's toggle can land on another replica between this replica's
  // first read and its write, and a boot-time value would overwrite it.
  try {
    let lastDesired: boolean | null = null;
    const readDesired = async (): Promise<boolean | null> => {
      try {
        lastDesired = await readTrafficDetectionEnabled(deps.db);
      } catch (err) {
        console.warn('[waf] could not read the traffic-detection setting:', err instanceof Error ? err.message : err);
        lastDesired = null;
      }
      return lastDesired;
    };
    const sim = await ensureAgentSimulationDefault(process.env.KUBECONFIG, readDesired);
    if (sim === 'created') {
      console.info(`[waf] crowdsec-agent-simulation created — malicious traffic detection ${lastDesired === false ? 'DISABLED (saved choice)' : 'enabled, http-crawl-non_statics alert-only'}`);
    } else if (sim === 'reconciled') {
      console.info(`[waf] crowdsec-agent-simulation re-applied the saved choice — malicious traffic detection ${lastDesired ? 'enabled' : 'DISABLED'}`);
    }
  } catch (err) {
    console.warn('[waf] could not ensure the scenario-simulation default:', err instanceof Error ? err.message : err);
  }

  const app = Fastify({
    logger: deps.config.NODE_ENV !== 'test' && {
      level: deps.config.LOG_LEVEL,
      // Redact sensitive segments from request URLs in access logs.
      // The system-backup secrets-bundle download URL contains the
      // one-shot HMAC token as a path parameter; without redaction it
      // would land in pino's default `{ req: { url } }` line and any
      // operator with log-read access could harvest tokens before
      // their single-use mark fires. The redact path uses pino's
      // bracket notation; censor with a literal placeholder.
      redact: {
        paths: ['req.url'],
        censor: (value: unknown): unknown => {
          if (typeof value !== 'string') return value;
          let out = value;
          // System Backup signed download URL with HMAC token in path.
          out = out.replace(
            /\/api\/v1\/system-backup\/secrets\/download\/[^/?#]+/,
            '/api/v1/system-backup/secrets/download/[REDACTED]',
          );
          // Node-terminal WebSocket upgrade URL — the `token` query
          // param is the single-use, sessionId-bound ws-token, and `jwt`
          // is the 30-min access JWT (browsers can't set Authorization on
          // a WebSocket, so it rides the query string). Logging either
          // would let anyone with log-read access harvest a live
          // credential. Strip token, jwt, AND replica (the replica anchor
          // names a platform-api pod hostname — not sensitive but no value
          // in logs).
          out = out.replace(
            /([?&])(token|jwt|replica)=([^&#]+)/g,
            '$1$2=[REDACTED]',
          );
          return out;
        },
      },
    },
    genReqId: () => crypto.randomUUID(),
    bodyLimit: 50 * 1024 * 1024, // 50MB for SQL imports
    // Two routes encode HMAC tokens in path parameters:
    //   - System Backup secrets-bundle download: <uuid>.<expiresMs>.<mac> ≈ 115 chars
    //   - Tenant bundles signed-URL export: base64url(JSON{v,b,f,p,e,n}).b64url(mac).
    //     With an encrypted password envelope p={iv,tag,ct} (AES-256-GCM
    //     16+16+ciphertext bytes base64url'd) the token grows to ~290-340
    //     chars even on a short password. Default maxParamLength (100)
    //     makes find-my-way refuse to match and Fastify returns 404
    //     silently. Bump generously — 1024 is plenty of headroom and
    //     shorter URLs are not affected.
    // Under routerOptions: Fastify 5 deprecates router settings at the top
    // level (FSTDEP022, printed at every start).
    routerOptions: { maxParamLength: 1024 },
    // trustProxy: the panel nginx terminates the hop from Traefik and
    // forwards as HTTP to the platform-api pod. Without this,
    // request.protocol returns "http" — which breaks OIDC because the
    // redirect_uri sent to Dex is "http://admin.../callback" while Dex's
    // static tenant only allows "https://admin.../callback" →
    // "Unregistered redirect_uri." Surfaced by integration-oidc-dex.sh.
    //
    // hardening: this was `true`, i.e. "trust EVERY hop", which
    // makes proxy-addr return the left-most X-Forwarded-For entry — the
    // one furthest from us and the one a client could have written. That
    // value feeds request.ip, which keys the unauthenticated login rate
    // limit and is persisted as the audit-log / refresh-token source IP.
    //
    // It is NOT currently exploitable: Traefik fronts every route with
    // `forwardedHeaders.trustedIPs=127.0.0.1/32`, so it strips any
    // client-supplied X-Forwarded-For / X-Real-IP / Forwarded header and
    // re-stamps its own. Verified against staging: five spoof
    // variants (single XFF, doubled XFF, XFF chain, X-Real-IP, RFC7239
    // Forwarded) all still audited the true client IP.
    //
    // We narrow it anyway, because that safety lives one layer up and is
    // operator-tunable: the documented way to front the cluster with an
    // external L4/L7 load balancer is to ADD that LB's CIDR to
    // `forwardedHeaders.trustedIPs`, at which point Traefik starts passing
    // client XFF through and `trustProxy: true` would honour it verbatim.
    //
    // The list below is the platform's app-level trusted-proxy set — the
    // same RFC1918 super-set the panel nginx templates use for
    // `set_real_ip_from` (operator decision; the pod CIDR
    // 10.42.0.0/16 sits inside 10.0.0.0/8). proxy-addr walks the chain
    // right-to-left and stops at the first address NOT in this list, so a
    // public IP a client prepends is ignored rather than adopted.
    // Behaviour for real traffic is unchanged: the only in-cluster hops
    // (Traefik pod → nginx pod) are private, and a genuinely private-
    // sourced client (mesh VPN) still resolves to its own address.
    trustProxy: resolveTrustedProxyCidrs(),
  });

  // The operation catalog for AI agents (MCP) — Fastify's own route table,
  // collected by an onRoute hook, so it must exist before any route does.
  const { collectOperations } = await import('./modules/mcp/catalog.js');
  const operationCatalog = collectOperations(app);

  // Plugins
  // CORS — restrict to known origins; fallback to permissive in development only
  const allowedOrigins = deps.config.CORS_ORIGINS
    ? deps.config.CORS_ORIGINS.split(',').map((s) => s.trim())
    : deps.config.NODE_ENV === 'production'
      ? [] // No open CORS in production — must be configured
      : true; // Permissive in development/test
  // An empty body with `Content-Type: application/json` means `{}`.
  //
  // Fastify's built-in JSON parser rejects a body-less request that carries the
  // JSON content-type with FST_ERR_CTP_EMPTY_JSON_BODY (400). That is defensible
  // in the abstract, but it silently BROKE existing API consumers when the
  // dependency moved: several endpoints take no body at all (POST …/files/start,
  // …/files/stop, …/refresh-route-dns), and sending the JSON header on a
  // body-less POST is an extremely common client default — curl -X POST -H
  // 'Content-Type: application/json' with no -d, most HTTP libraries with a
  // default header set, and so on. Measured on DEV: such a call returned 200
  // before the bump and 400 after it.
  //
  // Both panels happen to be immune (their apiFetch only sets the header when
  // there IS a body), so this was invisible from the UI — it would have surfaced
  // as external automation breaking after an upgrade, with nothing in the
  // release notes, because nobody chose the change.
  //
  // Restoring the tolerant behaviour keeps the API contract stable. A malformed
  // (non-empty, non-JSON) body is still a 400, and routes that require fields
  // still fail their Zod validation exactly as before — an empty object simply
  // reaches the validator instead of being rejected by the parser.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (typeof body !== 'string' || body.trim() === '') {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body));
    } catch (err) {
      (err as Error & { statusCode?: number }).statusCode = 400;
      done(err as Error);
    }
  });

  // The agent endpoints (MCP, OAuth, their discovery documents) are called by
  // MCP clients from any origin, including browser-based ones, and carry a
  // Bearer token or nothing — never a cookie — so `*` without credentials is
  // safe for them. Everything else keeps the configured panel origins.
  const { isAgentPath } = await import('./modules/mcp/paths.js');
  await app.register(fastifyCors, {
    delegator: (req, cb) => {
      if (isAgentPath(req.url ?? '')) {
        cb(null, { origin: '*', credentials: false, exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'] });
        return;
      }
      cb(null, { origin: allowedOrigins });
    },
  });
  await app.register(fastifyCompress, COMPRESS_OPTIONS);
  // @fastify/multipart powers the tenant-bundles import endpoint
  // (encrypted tarball upload). Limits chosen to allow >1 GiB
  // bundles — staging has bundles in the 200-800 MiB range and
  // multi-region transfers in the field will hit larger.
  await app.register(fastifyMultipart, {
    limits: {
      fileSize: 5 * 1024 * 1024 * 1024, // 5 GiB hard ceiling
      files: 1,
      fields: 16,
    },
  });
  await app.register(websocket);
  await app.register(fastifyJwt, { secret: deps.config.JWT_SECRET });

  // Decorate DB first so registerRateLimit can read the configured limit
  // from the system_settings row. Falls back to env (API_RATE_LIMIT) then
  // to the built-in default of 100 req/min.
  app.decorate('db', deps.db);
  app.decorate('config', deps.config);
  const rateLimitMax = await resolveRateLimitMax(deps.db);
  await registerRateLimit(app, { max: rateLimitMax });
  registerAuth(app);
  // API-token scopes, judged again once the body is parsed — the half of
  // shared/api-scope.ts that body-dependent rules need (authenticate does
  // the rest, in whichever hook a route runs it).
  {
    const { enforceApiScope } = await import('./shared/api-scope.js');
    app.addHook('preHandler', async (request) => { enforceApiScope(request, 'handler'); });
  }

  // Error handler
  app.setErrorHandler(errorHandler);

  // Audit logging (fire-and-forget on mutations)
  registerAuditHook(app, deps.db);

  // Postgres-PITR write lock: while a PITR restore is in flight,
  // reject any non-GET request that would write to the platform DB
  // (the source cluster is being torn down + replaced; writes during
  // that window get lost). The restore endpoint itself is allowlisted
  // so the operator can monitor status. Health checks (GET) are
  // unaffected. Returns 503 RESTORE_IN_PROGRESS with a Retry-After
  // hint so frontends can backoff cleanly.
  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
    const url = request.url;
    // Allowlist: status check + the PITR endpoint itself + auth/login
    // (operator may need to re-login during the long restore).
    // Use exact path matches (with optional querystring) so future
    // routes added under /api/v1/admin/postgres-restore/ don't
    // automatically bypass the lock.
    const path = url.split('?')[0];
    if (
      path === '/api/v1/admin/postgres-restore'
      || path === '/api/v1/admin/postgres-restore/status'
      || path.startsWith('/api/v1/auth/')
      || path.startsWith('/api/v1/healthz')
    ) return;
    // Cluster-wide check: any replica's in-memory lock OR the
    // DB-backed lock written at the start of orchestration. With 3
    // platform-api replicas, only the replica running the
    // orchestration has the in-memory lock — the other two need the
    // DB lock to know to reject writes. One DB read per non-GET
    // request; cached briefly under load via the existing pg
    // connection pool.
    const lock = await isPostgresRestoreInProgressClusterWide(app.db);
    if (lock.inProgress) {
      reply.code(503).header('Retry-After', '60').send({
        error: {
          code: 'RESTORE_IN_PROGRESS',
          message: `Postgres PITR restore in progress (started ${lock.startedAt?.toISOString()}, snapshot ${lock.snapshot}, source=${lock.source}). Writes are blocked until the restore completes.`,
          status: 503,
          remediation: 'Wait for the restore to complete; poll GET /api/v1/admin/postgres-restore/status',
        },
      });
    }
  });

  // Response caching (global onSend hook captures responses for cached routes)
  app.addHook('onSend', cacheOnSendHook);

  // OpenAPI / Swagger documentation
  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: 'Hosting Platform API',
        description: 'Management API for the Kubernetes web hosting platform',
        version: '0.1.0',
      },
      servers: [
        { url: 'http://localhost:3000', description: 'Development' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
  });

  // LOW-hardening: serve the interactive Swagger UI (which also exposes the
  // full OpenAPI document at /api/docs/json) only OUTSIDE production. The spec
  // is generated from the code, so on a live deployment it's an unauthenticated
  // enumeration of every endpoint + shape for no operator benefit. The
  // `fastifySwagger` plugin above still runs so `app.swagger()` works in tests
  // and dev; only the public UI route is withheld in production.
  const isProd = (deps.config.PLATFORM_ENV ?? deps.config.NODE_ENV) === 'production';
  if (!isProd) {
    await app.register(fastifySwaggerUi, {
      routePrefix: '/api/docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: true,
      },
    });
  }

  // Unauthenticated liveness probe for Docker/K8s health checks
  app.get('/api/v1/healthz', async () => ({ status: 'ok' }));

  // Detailed status — requires auth (exposes infrastructure state)
  app.get('/api/v1/admin/status', {
    onRequest: [authenticate, requireRole('super_admin', 'admin', 'support', 'read_only')],
    preHandler: createCacheMiddleware(10_000),
    schema: {
      tags: ['Admin'],
      summary: 'Health check / system status',
      response: {
        200: {
          type: 'object',
          properties: {
            data: {
              type: 'object',
              properties: {
                status: { type: 'string', enum: ['healthy', 'degraded', 'unhealthy'] },
                timestamp: { type: 'string', format: 'date-time' },
                version: { type: 'string' },
                services: {
                  type: 'object',
                  properties: {
                    kubernetes: { type: 'string', enum: ['ok', 'degraded', 'error'] },
                    redis: { type: 'string', enum: ['ok', 'error'] },
                    database: { type: 'string', enum: ['ok', 'error'] },
                  },
                },
              },
            },
          },
        },
      },
    },
  }, async () => {
    const { checkDatabase, checkKubernetes, checkRedis } = await import('./modules/health/service.js');
    const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');

    const kubeconfigPath = (deps.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    let k8sCore;
    try { k8sCore = createK8sClients(kubeconfigPath).core; } catch { /* no kubeconfig */ }

    const [dbStatus, k8sStatus, redisStatus] = await Promise.all([
      checkDatabase(deps.db),
      checkKubernetes(k8sCore),
      checkRedis(),
    ]);

    const statuses = [dbStatus, k8sStatus, redisStatus];
    const hasError = statuses.some((s) => s.status === 'error');
    const hasDegraded = statuses.some((s) => s.status === 'degraded');

    return {
      data: {
        status: hasError ? 'unhealthy' : hasDegraded ? 'degraded' : 'healthy',
        timestamp: new Date().toISOString(),
        // Report the running platform version (injected from the platform-version
        // ConfigMap via the PLATFORM_VERSION env). This is what the admin
        // dashboard's version badge shows; a literal '0.1.0' here made every
        // cluster report v0.1.0 regardless of the deployed release.
        version: process.env.PLATFORM_VERSION ?? '0.1.0',
        services: {
          kubernetes: k8sStatus.status,
          redis: redisStatus.status,
          database: dbStatus.status,
        },
      },
    };
  });

  // Prometheus HTTP-histogram hook (ADR-051 phase 2) — MUST register
  // before the app boots: Fastify rejects request-lifecycle hooks once
  // the root plugin is loaded (AVV_ERR_ROOT_PLG_BOOTED — caught live on
  // the first #52 rollout when this sat in the post-boot scheduler
  // block). The exposition SERVER starts later with the schedulers.
  {
    const { registerHttpMetricsHook } = await import('./plugins/metrics-server.js');
    registerHttpMetricsHook(app);
  }

  // Routes
  await app.register(authRoutes, { prefix: '/api/v1' });
  await app.register(handoffRoutes, { prefix: '/api/v1' });
  await app.register(passkeyRoutes, { prefix: '/api/v1' });
  await app.register(stepUpRoutes, { prefix: '/api/v1' });
  await app.register(totpRoutes, { prefix: '/api/v1' });
  await app.register(planRoutes, { prefix: '/api/v1' });
  await app.register(regionRoutes, { prefix: '/api/v1' });
  await app.register(tenantRoutes, { prefix: '/api/v1' });
  await app.register(domainRoutes, { prefix: '/api/v1' });
  await app.register(subscriptionRoutes, { prefix: '/api/v1' });
  await app.register(bandwidthRoutes, { prefix: '/api/v1' });
  await app.register(metricsRoutes, { prefix: '/api/v1' });
  await app.register(cronJobRoutes, { prefix: '/api/v1' });
  await app.register(catalogRoutes, { prefix: '/api/v1' });
  await app.register(deploymentRoutes, { prefix: '/api/v1' });
  await app.register(customDeploymentRoutes, { prefix: '/api/v1' });
  await app.register(appPreviewSessionRoutes, { prefix: '/api/v1' });
  await app.register(appPreviewProxyRoutes, { prefix: '/api/v1' });
  await app.register(customDeploymentAdminRoutes, { prefix: '/api/v1' });
  await app.register(dashboardRoutes, { prefix: '/api/v1' });
  {
    const { tenantDashboardRoutes } = await import('./modules/dashboard/tenant-routes.js');
    await app.register(tenantDashboardRoutes, { prefix: '/api/v1' });
  }
  await app.register(auditLogRoutes, { prefix: '/api/v1' });
  // AI agents & API tokens: OAuth server + discovery (host root), the MCP
  // endpoint, and the user's own token management.
  {
    const { mcpOauthRoutes } = await import('./modules/mcp/oauth.js');
    const { mcpEndpointRoutes } = await import('./modules/mcp/server.js');
    const { mcpTokenRoutes } = await import('./modules/mcp/token-routes.js');
    await app.register(mcpOauthRoutes);
    await app.register(mcpEndpointRoutes(operationCatalog));
    await app.register(mcpTokenRoutes, { prefix: '/api/v1' });
    const { startMcpTokenReaper } = await import('./modules/mcp/reaper.js');
    const stopMcpReaper = startMcpTokenReaper(app.db, app.log);
    app.addHook('onClose', () => stopMcpReaper());
  }
  await app.register(storageSettingsRoutes, { prefix: '/api/v1' });
  await app.register(storageRoutes, { prefix: '/api/v1' });
  await app.register(dnsRecordRoutes, { prefix: '/api/v1' });
  await app.register(hostingSettingsRoutes, { prefix: '/api/v1' });
  await app.register(protectedDirectoryRoutes, { prefix: '/api/v1' });
  await app.register(sshKeyRoutes, { prefix: '/api/v1' });
  await app.register(sftpUserRoutes, { prefix: '/api/v1' });
  await app.register(sftpInternalRoutes, { prefix: '/api/v1' });
  await app.register(privateWorkerRoutes, { prefix: '/api/v1' });
  await app.register(privateWorkerInternalRoutes, { prefix: '/api/v1' });
  await app.register(privateWorkerAdminRoutes, { prefix: '/api/v1' });
  await app.register(resourceQuotaRoutes, { prefix: '/api/v1' });
  await app.register(cpuMigrationRoutes, { prefix: '/api/v1' });
  await app.register(storageLifecycleRoutes, { prefix: '/api/v1' });
  // R-X5: backup-rclone-shim admin surface (super_admin gate).
  // Lazy k8s client build so unit tests / CI without a kubeconfig
  // don't crash at route registration; production loads from the
  // platform-api pod's in-cluster config on every PUT/POST/GET.
  {
    const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
    const kubePath =
      ((app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined)
        ?? process.env.KUBECONFIG;
    await app.register(backupRcloneShimRoutes, {
      prefix: '/api/v1',
      buildK8sClients: () => {
        const clients = createK8sClients(kubePath);
        return { core: clients.core, apps: clients.apps };
      },
      encryptionKey:
        ((app.config as Record<string, unknown>).PLATFORM_ENCRYPTION_KEY as string | undefined)
          ?? process.env.PLATFORM_ENCRYPTION_KEY
          ?? '0'.repeat(64),
    });
  }
  await app.register(backupSchedulesRoutes, { prefix: '/api/v1' });
  await app.register(backupsOverviewRoutes, { prefix: '/api/v1' });
  await app.register(oidcRoutes, { prefix: '/api/v1' });
  await app.register(dnsServerRoutes, { prefix: '/api/v1' });
  await app.register(dnsApexDriftRoutes, { prefix: '/api/v1' });
  await app.register(certificateRoutes, { prefix: '/api/v1' });
  await app.register(certDownloadRoutes, { prefix: '/api/v1' });
  await app.register(k8sManifestRoutes, { prefix: '/api/v1' });
  await app.register(provisioningRoutes, { prefix: '/api/v1' });
  await app.register(nodeRoutes, { prefix: '/api/v1' });
  await app.register(nodeLabelRoutes, { prefix: '/api/v1' });
  await app.register(loadBalancerRoutes, { prefix: '/api/v1' });
  await app.register(tenantMigrationRoutes, { prefix: '/api/v1' });
  await app.register(clusterHealthRoutes, { prefix: '/api/v1' });
  await app.register(nodeHealthRoutes, { prefix: '/api/v1' });
  await app.register(tenantHealthRoutes, { prefix: '/api/v1' });
  await app.register(monitoringRoutes, { prefix: '/api/v1' });
  await app.register(trafficRoutes, { prefix: '/api/v1' });
  await app.register(platformStoragePolicyRoutes, { prefix: '/api/v1' });
  await app.register(namespaceIntegrityRoutes, { prefix: '/api/v1' });
  await app.register(orphanedVolumesRoutes, { prefix: '/api/v1' });
  await app.register(tenantLifecycleRoutes, { prefix: '/api/v1' });
  await app.register(systemSnapshotsRoutes, { prefix: '/api/v1' });
  await app.register(postgresRestoreRoutes, { prefix: '/api/v1' });
  await app.register(systemBackupRoutes, { prefix: '/api/v1' });
  await app.register(systemBackupDownloadRoutes, { prefix: '/api/v1' });
  await app.register(systemBackupPgDumpRoutes, { prefix: '/api/v1' });
  await app.register(systemBackupWalArchiveRoutes, { prefix: '/api/v1' });
  await app.register(walArchiveHealthRoutes, { prefix: '/api/v1' });
  await app.register(systemPvcRoutes, { prefix: '/api/v1' });
  await app.register(clusterNetworkRoutes, { prefix: '/api/v1' });
  await app.register(buildSecurityHardeningRoutes({ db: deps.db }), { prefix: '/api/v1' });
  await app.register(buildClusterTrustedProxiesRoutes({ db: deps.db }), { prefix: '/api/v1' });
  await app.register(fileManagerRoutes, { prefix: '/api/v1' });
  await app.register(tenantSnapshotsRoutes, { prefix: '/api/v1' });
  await app.register(notificationRoutes, { prefix: '/api/v1' });
  await app.register(notificationAdminRoutes, { prefix: '/api/v1' });
  await app.register(notificationUserRoutes, { prefix: '/api/v1' });
  await app.register(taskCenterRoutes, { prefix: '/api/v1' });
  await app.register(backupConfigRoutes, { prefix: '/api/v1' });
  await app.register(backupsV2Routes, { prefix: '/api/v1' });
  await app.register(backupsV2InternalUploadRoutes, { prefix: '/api/v1' });
  await app.register(backupsV2InternalDownloadRoutes, { prefix: '/api/v1' });
  await app.register(backupsV2ClientRoutes, { prefix: '/api/v1' });
  await app.register(databaseBackupStatusAdminRoutes, { prefix: '/api/v1' });
  await app.register(databaseBackupStatusTenantRoutes, { prefix: '/api/v1' });
  await app.register(bundleImportAdminRoutes, { prefix: '/api/v1' });
  await app.register(bundleImportTenantRoutes, { prefix: '/api/v1' });
  await app.register(backupRestoreRoutes, { prefix: '/api/v1' });
  await app.register(drRecoverRoutes, { prefix: '/api/v1' });
  await app.register(migrationRoutes, { prefix: '/api/v1' });
  await app.register(tenantRestoreRoutes, { prefix: '/api/v1' });
  await app.register(adminUserRoutes, { prefix: '/api/v1' });
  await app.register(healthRoutes, { prefix: '/api/v1' });
  await app.register(podPruneRoutes, { prefix: '/api/v1' });
  await app.register(searchRoutes, { prefix: '/api/v1' });
  await app.register(cnpgBackupHealthRoutes, { prefix: '/api/v1' });
  await app.register(cnpgBackupCatalogueRoutes, { prefix: '/api/v1' });
  await app.register(cnpgBackupNowRoutes, { prefix: '/api/v1' });
  await app.register(postgresBarmanRestoreRoutes, { prefix: '/api/v1' });
  await app.register(exportImportRoutes, { prefix: '/api/v1' });
  await app.register(emailDomainRoutes, { prefix: '/api/v1' });
  await app.register(emailDkimStatusRoutes, { prefix: '/api/v1' }); // M12: read-only DKIM status via Stalwart JMAP
  await app.register(emailDkimRotateRoutes, { prefix: '/api/v1' }); // 2026-05-06: manual DKIM rotation endpoint
  await app.register(emailDkimKeysRoutes, { prefix: '/api/v1' }); // tenant-panel DKIM signing-keys list
  // mail-submit (PHP sendmail-compat credential provisioning) removed:
  // obsolete + never production-tested. Tenant apps that need to send mail
  // configure an external SMTP relay (or mail.<apex> with manual credentials)
  // directly in the application. See CHANGELOG.
  await app.register(mailImapsyncRoutes, { prefix: '/api/v1' });
  await app.register(mailAdminRoutes, { prefix: '/api/v1' });
  // R6 PR 2: Stalwart webhook ingest (HMAC-authed, netpol-scoped) +
  // tenant mail usage. The webhook plugin carries its own raw-body
  // JSON parser — keep it isolated in its own register call.
  await app.register(mailEventsWebhookRoutes, { prefix: '/api/v1' });
  await app.register(mailUsageRoutes, { prefix: '/api/v1' });
  await app.register(mailReportRoutes, { prefix: '/api/v1' });
  await app.register(pleskMigrationRoutes, { prefix: '/api/v1' });
  await app.register(registerMailDriftRoutes, { prefix: '/api/v1' });
  // Phase 3.C.1: public autodiscover routes — no /api/v1 prefix.
  // Email tenants hit these BEFORE auth, at well-known paths on
  // the platform base URL (or at autoconfig.<domain> / autodiscover.<domain>
  // CNAMEs that resolve to the platform ingress).
  await app.register(emailAutodiscoverRoutes);
  await app.register(emailSslStatusRoutes, { prefix: '/api/v1' });
  await app.register(mailStatsRoutes, { prefix: '/api/v1' });
  await app.register(mailboxRoutes, { prefix: '/api/v1' });
  await app.register(loginPasswordRoutes, { prefix: '/api/v1' }); // login passwords (Stalwart app passwords)
  await app.register(emailAliasRoutes, { prefix: '/api/v1' });
  await app.register(mailboxAliasRoutes, { prefix: '/api/v1' });
  await app.register(smtpRelayRoutes, { prefix: '/api/v1' });
  await app.register(smtpRelayTenantRoutes, { prefix: '/api/v1' });
  await app.register(webmailSettingsRoutes, { prefix: '/api/v1' });
  await app.register(platformUrlsRoutes, { prefix: '/api/v1' });
  const { platformDomainRoutes } = await import('./modules/platform-domain/routes.js');
  await app.register(platformDomainRoutes, { prefix: '/api/v1' });
  await app.register(platformUpdateRoutes, { prefix: '/api/v1' });
  await app.register(releaseSourceRoutes, { prefix: '/api/v1' });
  await app.register(platformUpgradeRoutes, { prefix: '/api/v1' });
  await app.register(sslCertRoutes, { prefix: '/api/v1' });
  await app.register(eolScannerRoutes, { prefix: '/api/v1' });
  await app.register(tlsSettingsRoutes, { prefix: '/api/v1' });
  await app.register(dnsResolverRoutes, { prefix: '/api/v1' });
  await app.register(ingressRouteRoutes, { prefix: '/api/v1' });
  await app.register(wafLogRoutes, { prefix: '/api/v1' });
  await app.register(wafTrustedIpRoutes, { prefix: '/api/v1' });
  await app.register(ingressAuthRoutes, { prefix: '/api/v1' });
  await app.register(oidcProvidersRoutes, { prefix: '/api/v1' });
  await app.register(ingressMtlsRoutes, { prefix: '/api/v1' });
  // Internal mTLS revocation gate — registered WITHOUT the /api/v1 prefix so
  // it is reachable only in-cluster (Traefik forwardAuth → platform-api
  // Service), never via the public admin panel. No auth hook (see the file).
  await app.register(mtlsVerifyRoutes);
  await app.register(mtlsProvidersRoutes, { prefix: '/api/v1' });
  await app.register(zitiProvidersRoutes, { prefix: '/api/v1' });
  await app.register(zrokProvidersRoutes, { prefix: '/api/v1' });
  await app.register(deploymentNetworkAccessRoutes, { prefix: '/api/v1' });
  await app.register(sqliteRoutes, { prefix: '/api/v1' });

  const { systemSettingsRoutes } = await import('./modules/system-settings/routes.js');
  await app.register(systemSettingsRoutes, { prefix: '/api/v1' });

  const { containerConsoleRoutes } = await import('./modules/container-console/routes.js');
  await app.register(containerConsoleRoutes, { prefix: '/api/v1' });

  // Admin node-terminal: privileged root shell on cluster nodes via
  // nsenter into host PID 1. Gated by NODE_TERMINAL_ENABLED so we can
  // ship the backend + integration harness before the UI lights up.
  // Default-off; staging/local override sets it to 'true'.
  const nodeTerminalEnabled = String(
    (deps.config as Record<string, unknown>).NODE_TERMINAL_ENABLED
      ?? process.env.NODE_TERMINAL_ENABLED
      ?? 'false',
  ).toLowerCase() === 'true';
  if (nodeTerminalEnabled) {
    const { nodeTerminalRoutes } = await import('./modules/node-terminal/routes.js');
    await app.register(nodeTerminalRoutes, { prefix: '/api/v1' });
  }

  // SYSTEM tenant internal-only route (POST /internal/system-tenant/ensure).
  // Called by scripts/bootstrap.sh after platform-api is healthy so the
  // installer can confirm SYSTEM was created. Server-side startup runs
  // the same code path automatically — this endpoint is for visibility.
  const { systemTenantRoutes } = await import('./modules/system-tenant/routes.js');
  await app.register(systemTenantRoutes, { prefix: '/api/v1' });

  // Start background schedulers (skip in test environment)
  if (deps.config.NODE_ENV !== 'test') {
    app.addHook('onReady', async () => {
      // In-memory cache replaces Redis (M14). getRedis() now returns
      // a per-process LRU; no connect() call needed. Initialize it
      // here for parity with the previous startup-warm pattern.
      getRedis();

      // Best-effort startup reconciliation (PITR-lock recovery + ingress / host /
      // secrets-mirror reconcilers). These do DB + k8s work that MUST NOT block
      // readiness: when postgres is transiently unreachable — e.g. a PITR restore
      // deletes+recreates system-db mid-run, or a backup-target toggle restarts
      // this pod during that window — awaiting them in onReady blows past
      // Fastify's onReady timeout → the readiness probe starves → CrashLoopBackOff,
      // and every crash fails the in-flight requests of whatever integration suite
      // is running (the "different flake every run" symptom). Fire-and-forget, the
      // same pattern the quota reconciler below already uses; each block keeps its
      // own try/catch so one failing reconciler never affects the others.
      void (async () => {

      // Crash-safe PITR lock recovery. If the previous platform-api
      // process died mid-restore, the persisted lock row in
      // platform_settings tells us so — emit a sticky admin
      // notification with enough context to recover by hand, then
      // clear the lock so writes are not blocked forever. Also
      // best-effort cleans up leftover temp PITR clusters (identified
      // by the insula.host/pitr-restore=true label) so
      // they don't pin Longhorn volumes.
      try {
        const { recoverInterruptedRestore } = await import('./modules/postgres-restore/service.js');
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        const cfg = app.config as Record<string, unknown>;
        const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
        const k8s = createK8sClients(kubeconfigPath);
        await recoverInterruptedRestore(app.db, k8s);
      } catch (err) {
        app.log.error({ err }, 'PITR interrupted-restore recovery failed at startup');
      }

      // Strip a stale `max` from tenant LimitRanges.
      //
      // The tier model briefly wrote `max.cpu` into every tenant namespace.
      // It policed the platform's OWN Jobs rather than the tenant — the
      // file-backup Job declares 1.5 cores, a 1-core `max` refused it at
      // admission, and the bundle finished `partial` with the files missing
      // and nothing reporting a failure.
      //
      // The builder stopped writing it two releases ago, and that reconciled
      // nothing: a builder only runs when something applies it, and the only
      // appliers are provisioning and the per-tenant Apply button. Twenty-four
      // of thirty-one namespaces on the reference cluster kept their `max` and
      // kept failing their file backups nightly while the notes said it was
      // fixed. A corrected builder is not a corrected cluster; this is the
      // half that was missing.
      //
      // Narrow on purpose: it removes `max` and nothing else. Rewriting
      // `default` would replace every running pod in the namespace, which is
      // why applying a tier is an operator action and not a boot-time one.
      try {
        const { sweepStaleLimitRangeMax, limitRangeName } = await import('./modules/cpu-migration/limitrange-sweep.js');
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        const cfg = app.config as Record<string, unknown>;
        const k8s = createK8sClients(cfg.KUBECONFIG_PATH as string | undefined);
        const result = await sweepStaleLimitRangeMax(app.db, {
          read: async (namespace) => {
            try {
              return await k8s.core.readNamespacedLimitRange({
                name: limitRangeName(namespace), namespace,
              } as never) as never;
            } catch (err) {
              // 404 = this namespace has no CPU LimitRange, which is fine.
              if ((err as { statusCode?: number })?.statusCode === 404) return null;
              throw err;
            }
          },
          replace: async (namespace, body) => {
            await k8s.core.replaceNamespacedLimitRange({
              name: limitRangeName(namespace), namespace, body,
            } as never);
          },
        });
        if (result.stripped.length > 0 || result.failed.length > 0) {
          app.log.warn(
            { scanned: result.scanned, stripped: result.stripped, failed: result.failed },
            'removed stale LimitRange max.cpu from tenant namespaces — their file backups were being refused at admission',
          );
        }
      } catch (err) {
        app.log.error({ err }, 'stale LimitRange max sweep failed at startup');
      }

      // Reconcile platform-ingress hosts from the DB-configured panel URLs.
      // Kustomize overlays no longer hardcode spec.rules/tls — platform-api
      // owns them via server-side apply. On every startup we sync the live
      // Ingress with whatever URLs are currently in system_settings so
      // restarts and redeploys converge to the desired state.
      // The panels' OAuth2 Proxies are part of the same desired state: the
      // sync applies each protected panel's proxy, its Middlewares, then the
      // routes (in that order), and removes what nothing references.
      // A failure here is retried a few times rather than dropped: nothing else
      // re-runs this sync until the next restart or admin action, and a
      // transient API hiccup during a rollout must not leave it half-applied.
      const { syncPanelProxies, panelProxySyncConfig } = await import('./modules/oidc/panel-proxy-sync.js');
      const STARTUP_SYNC_ATTEMPTS = 5;
      const STARTUP_SYNC_RETRY_MS = 60_000;
      const startupSync = async (attempt: number): Promise<void> => {
        try {
          await syncPanelProxies(app.db, panelProxySyncConfig(app.config as Record<string, unknown>), { waitReady: false });
          app.log.info({ attempt }, 'startup: panel ingress + OAuth2 Proxies reconciled from DB');
        } catch (err) {
          if (attempt >= STARTUP_SYNC_ATTEMPTS) {
            app.log.error({ err, attempt }, 'startup: panel ingress reconcile failed — giving up until the next restart');
            return;
          }
          app.log.warn({ err, attempt }, 'startup: panel ingress reconcile failed — retrying');
          setTimeout(() => { void startupSync(attempt + 1); }, STARTUP_SYNC_RETRY_MS).unref();
        }
      };
      await startupSync(1);

      // R16 seed-then-disown: converge the platform-owned Traefik hostnames
      // that follow the platform apex (stalwart web-admin UI in mail ns + the
      // private-worker tunnel anchor in platform-system ns) on boot. Flux
      // re-seeds the static `${DOMAIN}` default on every git sync; this re-owns
      // the live Host + cert dnsNames from the DB apex so a prior rename sticks
      // across restarts/redeploys. Best-effort — never blocks startup.
      try {
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        const { reconcileStalwartWebadminIngress } = await import(
          './modules/mail-admin/stalwart-webadmin-ingress.js'
        );
        const { reconcileTunnelAnchorIngress } = await import(
          './modules/private-workers/anchor-ingress-reconciler.js'
        );
        const cfg = app.config as Record<string, unknown>;
        const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
        const k8s = createK8sClients(kubeconfigPath);
        const { reconcileTunnelAnchorMiddlewares } = await import(
          './modules/private-workers/anchor-ingress-reconciler.js'
        );
        const { reconcileSuspendedPageIngress } = await import(
          './modules/tenant-lifecycle/suspended-page.js'
        );
        const [sw, ta, taMw, sp] = await Promise.all([
          reconcileStalwartWebadminIngress(app.db, k8s.custom, app.log),
          reconcileTunnelAnchorIngress(app.db, k8s.custom, app.log),
          // The anchor is `reconcile: disabled`, so a manifest change reaches
          // fresh installs only — existing clusters gain the WAF chain here.
          reconcileTunnelAnchorMiddlewares(k8s.custom, app.log),
          // The suspended page + every suspended tenant's redirect target.
          reconcileSuspendedPageIngress(app.db, k8s.custom, app.log, cfg.CLUSTER_ISSUER_NAME as string | undefined),
        ]);
        if (
          sw.ingressRoute?.patched || sw.certificate?.patched ||
          ta.ingressRoute?.patched || ta.certificate?.patched || taMw.patched ||
          sp.created.length > 0 || sp.ingressRoute?.patched || sp.certificate?.patched ||
          (sp.redirects?.repointed.length ?? 0) > 0
        ) {
          app.log.info(
            { stalwartWebadmin: sw.host, tunnelAnchor: ta.host, suspendedPage: sp.host },
            'startup: platform-owned Traefik hosts reconciled from DB apex',
          );
        }
        // After the batch above, not inside it: those reconcilers rewrite the
        // same IngressRoutes' routes arrays, and two concurrent MERGE_PATCHes
        // of one array lose one of the edits.
        const { reconcileCompressRouteBounds } = await import('./shared/traefik-compress-bounds.js');
        await reconcileCompressRouteBounds(k8s.custom, app.log);
      } catch (err) {
        app.log.warn(
          { err },
          'startup: stalwart web-admin / tunnel anchor host reconcile skipped (k8s unavailable)',
        );
      }

      // platform-secrets mirror drift-guard: re-assert the platform-system copy
      // of `platform-secrets` against the `platform`-ns source on boot so the
      // sftp-gateway's internal-auth secret (internal-secret) + mailbox-cred key
      // (platform-encryption-key) can't silently drift. A stale mirror makes the
      // gateway's X-Internal-Auth mismatch platform-api → every SFTP auth 403s.
      // Bootstrap only mirrors once (skip-if-exists), so a rotation of the source
      // used to leave the mirror stale forever. Paired with the Deployment's
      // `secret.reloader.stakater.com/reload` annotation so a heal auto-restarts
      // the gateway. Best-effort — never blocks startup.
      try {
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        const { reconcilePlatformSecretsMirror } = await import(
          './modules/platform-secrets/mirror-reconciler.js'
        );
        const cfg = app.config as Record<string, unknown>;
        const k8s = createK8sClients(cfg.KUBECONFIG_PATH as string | undefined);
        await reconcilePlatformSecretsMirror(k8s.core, app.log);
      } catch (err) {
        app.log.warn({ err }, 'startup: platform-secrets mirror reconcile skipped (k8s unavailable)');
      }
      })().catch((err) => app.log.error({ err }, 'startup: best-effort reconciliation task crashed (non-fatal)'));

      // PR 2 (network-access two-tier): re-reconcile every tenant
      // ResourceQuota on boot to ensure the new scopeSelector + plan-
      // exact limits are in place. Idempotent — quotas already in the
      // target shape are no-ops. Best-effort: failure of this hook
      // does NOT abort startup; per-tenant errors are logged.
      // Fire-and-forget: boot-time quota reconciliation walks every
      // tenant and round-trips the k8s API once per row. With 30+
      // tenants that easily exceeds Fastify's 60s onReady timeout
      // and starves the readiness probe → CrashLoopBackOff. Kick it
      // off async so the API comes up immediately; the reconciler
      // logs scanned/reconciled/errors when it finishes.
      void (async () => {
        try {
          const { createK8sClients: createK8s } = await import('./modules/k8s-provisioner/k8s-client.js');
          const { reconcileAllTenantQuotas } = await import('./modules/k8s-provisioner/quota-reconciler.js');
          const quotaK8s = createK8s((app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined);
          await reconcileAllTenantQuotas(app.db, quotaK8s, app.log);
        } catch (err) {
          app.log.warn({ err }, 'startup: quota reconcile skipped (k8s unavailable)');
        }
      })();

      // Converge the per-tenant NetworkPolicies on boot so the tenant-isolation
      // hardening (drop the cross-tenant pod-CIDR ipBlock + add the tenant-egress
      // default-deny) reaches PRE-EXISTING tenants without waiting for each to be
      // touched by a provisioning op. Fire-and-forget for the same reason as the
      // quota sweep above — walking every tenant namespace round-trips the kube
      // API per row and must not block readiness.
      void (async () => {
        try {
          const { createK8sClients: createK8s } = await import('./modules/k8s-provisioner/k8s-client.js');
          const { reconcileAllTenantNetworkPolicies } = await import('./modules/k8s-provisioner/tenant-network-policies.js');
          const netpolK8s = createK8s((app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined);
          await reconcileAllTenantNetworkPolicies(app.db, netpolK8s, app.log);
        } catch (err) {
          app.log.warn({ err }, 'startup: tenant network-policy reconcile skipped (k8s unavailable)');
        }
      })();

      // Converge platform-managed mailbox mail rules (send-only permission
      // profile + forwarding/ereject Sieve scripts) on boot — the platform
      // DB is authoritative and Stalwart-side state can drift (mail-drift
      // recreate, tenant restore, ManageSieve edits). Fire-and-forget:
      // walking the mailboxes round-trips Stalwart per row and must not
      // block readiness.
      void (async () => {
        try {
          const { reconcileAllMailboxMailRules } = await import('./modules/mailboxes/mail-rules-reconcile.js');
          await reconcileAllMailboxMailRules(app.db);
        } catch (err) {
          app.log.warn({ err }, 'startup: mailbox mail-rules reconcile skipped');
        }
      })();

      // Converge email aliases (Stalwart MailingLists) + domain catch-alls
      // on boot — same authoritative-DB pattern as the mail-rules sweep.
      void (async () => {
        try {
          const { reconcileAllEmailAliases } = await import('./modules/email-aliases/aliases-reconcile.js');
          await reconcileAllEmailAliases(app.db);
        } catch (err) {
          app.log.warn({ err }, 'startup: email-alias reconcile skipped');
        }
      })();

      // Converge per-mailbox aliases (account alias maps + send-as
      // identities) on boot — same authoritative-DB pattern.
      void (async () => {
        try {
          const { reconcileAllMailboxAliases } = await import('./modules/mailbox-aliases/aliases-reconcile.js');
          await reconcileAllMailboxAliases(app.db);
        } catch (err) {
          app.log.warn({ err }, 'startup: mailbox-alias reconcile skipped');
        }
      })();

      // Periodic mail-convergence sweep: the
      // DB→Stalwart reconciles used to run at boot only, so drift
      // introduced at runtime (restores, out-of-band edits, transient
      // push failures after the DB write) persisted until the next
      // platform-api restart. Re-run all three on a 15-min interval. A
      // guard skips a tick while the previous one is still running.
      {
        const MAIL_CONVERGENCE_SWEEP_MS = 15 * 60 * 1000;
        let sweepRunning = false;
        const sweepTimer = setInterval(() => {
          if (sweepRunning) return;
          sweepRunning = true;
          // One replica sweeps (lease): the passes list every account in
          // Stalwart, re-upload each mailbox's rules, and check-then-create
          // mailing lists and identities, which replicas running together can
          // create twice.
          void withSchedulerLease(app.db, 'mail-convergence-sweep', MAIL_CONVERGENCE_SWEEP_MS * 1.5, async () => {
            // Each reconcile is independent — one subsystem's structural
            // failure must not skip the others' convergence for a tick.
            try {
              try {
                const { reconcileAllMailboxMailRules } = await import('./modules/mailboxes/mail-rules-reconcile.js');
                await reconcileAllMailboxMailRules(app.db);
              } catch (err) {
                app.log.warn({ err }, 'periodic sweep: mail-rules reconcile failed (retried next tick)');
              }
              try {
                const { reconcileAllEmailAliases } = await import('./modules/email-aliases/aliases-reconcile.js');
                await reconcileAllEmailAliases(app.db);
              } catch (err) {
                app.log.warn({ err }, 'periodic sweep: email-alias reconcile failed (retried next tick)');
              }
              try {
                const { reconcileAllMailboxAliases } = await import('./modules/mailbox-aliases/aliases-reconcile.js');
                await reconcileAllMailboxAliases(app.db);
              } catch (err) {
                app.log.warn({ err }, 'periodic sweep: mailbox-alias reconcile failed (retried next tick)');
              }
            } finally {
              sweepRunning = false;
            }
          }, { log: app.log }).catch((err: unknown) => {
            app.log.warn({ err }, 'periodic sweep: lease failed (retried next tick)');
          }).finally(() => {
            // Also when the lease was not ours and nothing ran.
            sweepRunning = false;
          });
        }, MAIL_CONVERGENCE_SWEEP_MS);
        sweepTimer.unref?.();
        app.addHook('onClose', () => clearInterval(sweepTimer));
      }

      // Tenant cron. Deployment-type jobs exec into the tenant's own pod, so
      // the scheduler needs the kubeconfig the rest of the cluster callers use.
      const cronTimer = startCronScheduler(app.db, {
        kubeconfigPath:
          ((app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined)
          ?? process.env.KUBECONFIG,
      });
      app.addHook('onClose', async () => {
        clearInterval(cronTimer);
        // Failed runs still waiting out their interruption check are judged
        // now rather than lost with this process.
        await flushPendingFailureChecks();
      });

      // Prometheus exposition (ADR-051 phase 2): HTTP-histogram hook on
      // the main app + a bare node:http server on :9090 serving GET
      // /metrics only — a dedicated port so the F4 ":3000 = traefik-ns
      // only" invariant stays untouched. NetworkPolicy
      // allow-monitoring-to-platform-api-metrics scopes :9090 to the
      // monitoring namespace.
      {
        const { startMetricsServer } = await import('./plugins/metrics-server.js');
        const stopMetricsServer = startMetricsServer(app.log);
        app.addHook('onClose', async () => { await stopMetricsServer(); });
      }

      // Flux readiness gauge (feeds the flux-reconcile-errors rule).
      // Every replica refreshes platform_flux_unready_resources from the
      // kube API — Flux controllers expose no scrapeable failure signal
      // (see modules/monitoring/flux-status-collector.ts).
      {
        const { startFluxStatusCollector } = await import('./modules/monitoring/flux-status-collector.js');
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        const kubePath =
          ((app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined)
            ?? process.env.KUBECONFIG;
        const stopFluxCollector = startFluxStatusCollector(
          () => createK8sClients(kubePath).custom as unknown as
            import('./modules/monitoring/flux-status-collector.js').FluxCustomLister,
          app.log,
        );
        app.addHook('onClose', () => stopFluxCollector());

      }

      // Ingress-router probe (feeds the ingress-router-down rule). Asks the
      // only question that matched the outage: does a request for
      // the panel hostname still match a router? Every other signal was green.
      {
        const { startIngressRouterCollector } = await import('./modules/monitoring/ingress-router-collector.js');
        const stopIngressCollector = startIngressRouterCollector(
          async () => {
            try {
              // getPlatformApex, NOT ingress_base_domain: the supported
              // "rename platform apex" action deliberately leaves
              // ingress_base_domain alone, so deriving from it would leave
              // this probe watching the OLD hostnames — blind to the live
              // panels, which is the exact outage it exists to catch.
              const { getPlatformApex } = await import('./modules/system-settings/platform-domain.js');
              const apex = await getPlatformApex(app.db);
              // No apex configured yet (fresh cluster) → probe nothing rather
              // than emit a permanent -1 for a hostname that does not exist.
              return apex ? [`admin.${apex}`, `tenant.${apex}`] : [];
            } catch {
              return [];
            }
          },
          app.log,
        );
        app.addHook('onClose', () => stopIngressCollector());
      }

      // Node-terminal scheduler: idle-session sweep + orphan-Pod reap.
      // Same feature flag as the routes — when disabled, there are no
      // sessions or labelled Pods to sweep anyway.
      if (nodeTerminalEnabled) {
        const { startNodeTerminalScheduler } = await import('./modules/node-terminal/scheduler.js');
        const stopNodeTerminalScheduler = startNodeTerminalScheduler(app);
        app.addHook('onClose', () => stopNodeTerminalScheduler());
      }

      // Task tracker retention — reap orphans + delete old terminal rows.
      const taskRetentionTimer = startTaskRetention(app.db);
      app.addHook('onClose', () => clearInterval(taskRetentionTimer));

      // Data retention — prune the append-only tables that lack any other
      // retention: audit_logs (180d), tenant_lifecycle_transitions (90d,
      // cascades to tenant_lifecycle_hook_runs), storage_operations (90d),
      // provisioning_tasks (90d). Runs once at startup then every 6h.
      const dataRetentionTimer = startDataRetention(app.db);
      app.addHook('onClose', () => clearInterval(dataRetentionTimer));

      // Notification retention — runs once at startup then every 6h.
      //  - notification_deliveries: rows older than 30 days are dropped.
      //  - notifications: in-app inbox rows older than 90 days are dropped.
      //  - notification_rate_limit_buckets: rows whose window has ended
      //    are removed so the bucket table doesn't grow unboundedly.
      // Best-effort; failures log but don't crash. This was a bare 24h
      // setInterval with no startup run, which meant it never fired on a
      // cluster that rolls pods more often than daily — see the note in
      // modules/notifications/retention/scheduler.ts.
      const notificationRetentionTimer = startNotificationRetention(app.db);
      app.addHook('onClose', () => clearInterval(notificationRetentionTimer));

      // Digest flush. Ticks every 15 min — finer than the shortest digest
      // window (hourly), because the window is measured from the oldest queued
      // item and a coarser tick would add its own period on top of the delay
      // the user actually chose.
      const digestTimer = startDigestScheduler(app.db);
      app.addHook('onClose', () => clearInterval(digestTimer));

      // Escalation backstop: action notifications nobody has read. Hourly
      // against a 48h deadline — a finer sweep would add load for no earlier
      // signal.
      const escalationTimer = startEscalationScheduler(app.db);
      app.addHook('onClose', () => clearInterval(escalationTimer));

      // Phase 2: pg-boss email send worker. Best-effort start —
      // failures (no DATABASE_URL in unit tests, pg-boss schema lock
      // contention on cold start) leave email deliveries queued; a
      // future tick of the retention scan can re-enqueue them.
      //
      // CRITICAL: this MUST NOT be awaited in onReady. pg-boss `start()`
      // connects + runs schema migration and BLOCKS on a cold/unavailable DB
      // (it retries the connection internally rather than throwing). The outer
      // try/catch catches a thrown error but NOT a hang — so a transient DB
      // blip at startup (e.g. a CNPG failover/restart under load) would hang
      // this hook past Fastify's 60s onReady timeout, exit(1), and crash-loop
      // the WHOLE API, turning a few-second DB blip into a multi-minute
      // outage(observed during a full integration run). Register
      // the close hook synchronously, then fire-and-forget the start (mirrors
      // the quota reconciler above, which is detached for the same reason).
      // Deliveries stay queued until pg-boss connects; the re-enqueue scan
      // re-dispatches them.
      app.addHook('onClose', async () => { await stopBoss().catch(() => {}); });
      void (async () => {
        try {
          // Phase 6 prep: k8sCore is used by the stalwart-internal
          // Provider path to read master account creds from
          // mail/mail-secrets at send time. Best-effort — if the
          // platform-api has no kubeconfig, stalwart-internal sends
          // will fail with a clear error but every other Provider type
          // still works.
          const workerKubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
          let workerK8sCore: import('@kubernetes/client-node').CoreV1Api | null = null;
          try {
            const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
            workerK8sCore = createK8sClients(workerKubeconfigPath).core;
          } catch (err) {
            app.log.warn({ err }, '[notifications] email worker: k8s client unavailable — stalwart-internal Provider sends will fail until kubeconfig is wired');
          }
          await startEmailWorker({ db: app.db, k8sCore: workerK8sCore });
          await startNtfyWorker({ db: app.db });
          app.log.info('[notifications] email send worker started');
        } catch (err) {
          app.log.warn({ err }, '[notifications] email send worker failed to start (deliveries will stay queued)');
        }
      })();

      // Phase 3C: re-enqueue scan. Defense in depth — catches any
      // delivery row that got stuck in `queued` (pg-boss outage at
      // dispatch time) or `failed` with an overdue retry that pg-boss
      // never picked up. Best-effort; failures log but don't crash.
      const reenqueueTimer = startReenqueueScheduler(app.db, {
        info: (msg, extra) => app.log.info(extra ?? {}, msg),
        warn: (msg, err) => app.log.warn({ err }, msg),
      });
      app.addHook('onClose', () => clearInterval(reenqueueTimer));

      // Phase 4: subscription expiry-warning scheduler. Fires
      // `subscription.expiry_warning` for tenants whose
      // subscription_expires_at falls in the configured day windows
      // (default 7/3/1 days out). Dedupe-keyed so re-runs of the
      // scheduler don't flood inboxes.
      const expiryWarningTimer = startExpiryWarningScheduler(app.db, {
        info: (msg, extra) => app.log.info(extra ?? {}, msg),
        warn: (msg, err) => app.log.warn({ err }, msg),
      });
      app.addHook('onClose', () => clearInterval(expiryWarningTimer));

      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;

      // PITR Job watchdog: catch PITR Jobs whose
      // pod creation was rejected (ResourceQuota FailedCreate during
      // rollout transient). Without this, the chip stays in 'running'
      // forever + the PITR lock blocks subsequent restore attempts.
      // Read-only by default — only finalizes chip + releases lock,
      // doesn't delete the stuck Job CR (it eventually TTL-expires).
      // Flip via PITR_WATCHDOG_DELETE_STUCK_JOBS env to actively GC.
      try {
        const { startPitrJobWatchdog } = await import('./modules/postgres-restore/watchdog.js');
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        const k8sForWatchdog = createK8sClients(kubeconfigPath);
        const watchdog = startPitrJobWatchdog({
          db: app.db,
          k8s: k8sForWatchdog as unknown as Parameters<typeof startPitrJobWatchdog>[0]['k8s'],
          log: app.log as unknown as Parameters<typeof startPitrJobWatchdog>[0]['log'],
          deleteStuckJobs: process.env.PITR_WATCHDOG_DELETE_STUCK_JOBS === 'true',
        });
        app.addHook('onClose', () => watchdog.stop());
      } catch (err) {
        app.log.warn(`[pitr-watchdog] failed to start: ${(err as Error).message}`);
      }

      const cleanupTimer = startIdleCleanup(kubeconfigPath, undefined, { db: app.db });
      if (cleanupTimer) {
        app.addHook('onClose', () => clearInterval(cleanupTimer));
      }

      // File-manager recycle-bin expiry. Covers tenants who trash something and
      // never reopen the panel — without it the retention setting would be a
      // promise the code never keeps for exactly the accounts that need it.
      {
        const { startTrashReconciler } = await import('./modules/file-manager/trash-reconciler.js');
        const trashTimer = startTrashReconciler(app.db, kubeconfigPath);
        app.addHook('onClose', () => clearInterval(trashTimer));
      }

      const metricsTimer = startMetricsScheduler(app.db);
      app.addHook('onClose', () => clearInterval(metricsTimer));

      // Phase 2: daily reaper that folds hourly usage_metrics rows (>30d) into
      // daily rows (kept 1y) and purges — keeps the rollup store bounded.
      {
        const { startUsageReaper } = await import('./modules/metrics/usage-reaper-scheduler.js');
        const usageReaperTimer = startUsageReaper(app.db);
        app.addHook('onClose', () => clearInterval(usageReaperTimer));
      }

      // BW-2: per-tenant monthly bandwidth meter — hourly accumulates each
      // tenant namespace's transmit-byte delta (from vmsingle) into
      // tenants.bandwidth_gb_used, resetting at the UTC month boundary.
      {
        const { startBandwidthMeter } = await import('./modules/bandwidth/meter.js');
        const stopBandwidthMeter = startBandwidthMeter(app.db, app.log);
        app.addHook('onClose', () => stopBandwidthMeter());
      }

      // Every traffic graph's history in the platform database: hourly from
      // the metrics store, folded by the usage reaper above. Charts past the
      // store's 30 days read it, and it outlives losing the store.
      {
        const { startTrafficRollup } = await import('./modules/traffic/rollup-collect.js');
        const { createLiveRouteSource, k8sIngressRouteLister } = await import('./modules/traffic/live-ingress-routes.js');
        const stopTrafficRollup = startTrafficRollup(app.db, {
          liveRoutes: createLiveRouteSource(k8sIngressRouteLister(() => app.config?.KUBECONFIG_PATH)),
          log: app.log,
        });
        app.addHook('onClose', () => stopTrafficRollup());
      }

      // Phase 3.D.2: mailbox used_mb reconciliation (15 min default,
      // configurable via platform_settings key
      // `mailbox_usage_sync_interval_minutes`)
      // R1 PR 1: fail any Plesk discoveries orphaned by a restart mid-poll.
      // R1 PR 2: same for migrations orphaned mid-provision (Retry resumes).
      (async () => {
        try {
          const { failStaleDiscoveries } = await import('./modules/plesk-migration/discovery.js');
          const n = await failStaleDiscoveries(app.db);
          if (n > 0) app.log.info({ n }, 'plesk discovery: failed stale running rows on startup');
        } catch (err) {
          app.log.warn({ err }, 'plesk discovery: stale-sweep failed');
        }
        try {
          const { failStaleMigrations } = await import('./modules/plesk-migration/migrations.js');
          const n = await failStaleMigrations(app.db);
          if (n > 0) app.log.info({ n }, 'plesk migration: failed stale in-flight rows on startup');
        } catch (err) {
          app.log.warn({ err }, 'plesk migration: stale-sweep failed');
        }
      })();

      const mailStatsTimer = startMailStatsScheduler(app.db);
      // Phase 3 T5.3: stop function halts the self-rescheduling
      // chain — plain clearInterval is not enough because the
      // chain re-arms itself.
      app.addHook('onClose', () => stopMailStatsScheduler(mailStatsTimer));

      // Apex DNS drift DETECTION only (hourly). Never repairs on its own —
      // an additive write into a customer zone is an explicit operator action
      // from the DNS settings page. The scan just refreshes the stored report
      // that drives the drift banner.
      const apexDriftScheduler = startApexDriftScheduler(app.db, { log: app.log });
      app.addHook('onClose', () => apexDriftScheduler.stop());

      // R6 PR 1+2: mail self-heal — re-asserts the plan-based Stalwart
      // throttle/quota objects AND the mail-events webhook every 5 min
      // (and once shortly after boot) so a Stalwart restore/restart or
      // a missed trigger can't leave them drifted. Both no-op when in
      // sync and degrade to a logged skip when the mail stack is
      // absent (local dev). The webhook ensure only rolls the stalwart
      // pod when the object was actually created or drifted.
      {
        const { reconcileStalwartSendLimits } = await import('./modules/email-outbound/stalwart-throttles.js');
        const { ensureMailEventsWebhook } = await import('./modules/mail-events/webhook-reconciler.js');
        const { ensureStalwartStdoutTracer } = await import('./modules/mail-events/tracer-reconciler.js');
        const { ensureReportIntake } = await import('./modules/mail-events/report-intake-reconciler.js');
        const { ensureDmarcReportSender } = await import('./modules/mail-events/dmarc-report-sender.js');
        const { ensureMailBanExpiry } = await import('./modules/mail-admin/mail-ban-expiry.js');
        const { ensureSpamPolicy } = await import('./modules/mail-admin/spam-policy.js');
        const { ensurePlatformHostnameIntake } = await import('./modules/mail-events/platform-hostname-intake.js');
        const { pollDmarcReports } = await import('./modules/mail-events/dmarc.js');
        const { pollAbuseReports } = await import('./modules/mail-events/abuse-reports.js');
        const { pollTlsReports } = await import('./modules/mail-events/tls-reports.js');
        const { repairDmarcRuaRecords } = await import('./modules/mail-events/dmarc-rua-repair.js');
        const { evaluateMailThresholds } = await import('./modules/mail-events/thresholds.js');
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        let mailK8s: import('./modules/k8s-provisioner/k8s-client.js').K8sClients | undefined;
        try {
          mailK8s = createK8sClients(process.env.KUBECONFIG_PATH);
        } catch { /* local dev without kubeconfig — webhook ensure skips the pod roll */ }
        const runSelfHeal = () => {
          reconcileStalwartSendLimits(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'send-limit periodic reconcile failed');
          });
          ensureMailEventsWebhook(mailK8s, app.log).catch((err) => {
            app.log.warn({ err }, 'mail-events webhook ensure failed');
          });
          // Without this the mail server logs NOWHERE (its default
          // tracer targets a path the image does not have), which is
          // what made a live delivery outage invisible for hours.
          ensureStalwartStdoutTracer(app.log).catch((err) => {
            app.log.warn({ err }, 'stalwart stdout tracer ensure failed');
          });
          ensureReportIntake(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'report intake ensure failed');
          });
          // `postmaster@` and `abuse@` on the platform's OWN mail hostname —
          // the domain in every EHLO and in the TLS cert, which answered 550
          // to both. Runs on the same tick as the per-domain
          // intake above, so a fresh bootstrap converges as soon as the
          // hostname's Stalwart domain exists.
          ensurePlatformHostnameIntake(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'platform hostname intake ensure failed');
          });
          // Outbound DMARC reporting stays OFF unless an operator has named a
          // real local postmaster@ to send from. Reconciled every tick, not
          // set once: the Stalwart singleton starts empty and empty means
          // "use the built-in defaults", i.e. send from a hostname-derived
          // address that has no mailbox — so a restore would silently
          // reintroduce reports whose DSNs bounce.
          ensureDmarcReportSender(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'dmarc report sender ensure failed');
          });
          // Automatic IP bans expire (24 h unless the operator chose otherwise).
          // Reconciled every tick: the setting lives in the mail store, and a
          // restore or failover brings back the store as it was — including
          // Stalwart's own default, which is a ban that never expires.
          ensureMailBanExpiry(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'mail ban expiry ensure failed');
          });
          // DMARC enforced (p=reject refused, p=quarantine to Junk) and the
          // operator's spam thresholds. Reconciled every tick for the same
          // reason: a restored or failed-over store brings back Stalwart's
          // own defaults, which deliver forged mail to the inbox.
          ensureSpamPolicy(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'spam policy ensure failed');
          });
          pollDmarcReports(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'dmarc poll failed');
          });
          // Abuse complaints (ARF). The webhook nudges this too; the tick is
          // the floor, so an unsubscribed or dropped event delays a complaint
          // rather than losing it.
          pollAbuseReports(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'abuse report poll failed');
          });
          // TLS-RPT: inbound delivery health, reported by receivers.
          pollTlsReports(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'tls report poll failed');
          });
          // R5. The generator fix only reaches domains provisioned AFTER it;
          // the `_dmarc` record is written once at enable time and nothing
          // reconciles it afterwards. Without this, every already-enabled
          // domain keeps publishing a rua= address that cannot receive mail —
          // i.e. the whole installed base, and the feature delivers nothing to
          // any of it. A no-op once converged.
          {
            const encKey = (app.config as Record<string, unknown>).PLATFORM_ENCRYPTION_KEY as string | undefined;
            if (encKey) {
              repairDmarcRuaRecords(app.db, app.log, encKey).catch((err) => {
                app.log.warn({ err }, 'dmarc rua repair failed');
              });
            }
          }
          // Independent of the poll — a poll DB hiccup must not skip
          // threshold evaluation (in auto mode that would skip
          // enforcement, not just notifications).
          evaluateMailThresholds(app.db, app.log).catch((err) => {
            app.log.warn({ err }, 'mail threshold evaluation failed');
          });
        };
        // One replica self-heals: the webhook is looked up then created, and a
        // drifted object rolls the Stalwart pod — once per replica otherwise.
        // Sticky, so the per-process "force update" state stays with it.
        const run = () => {
          withSchedulerLease(app.db, 'mail-self-heal', 5 * 60_000 * 1.5, async () => { runSelfHeal(); })
            .catch((err: unknown) => app.log.warn({ err }, 'mail self-heal: lease failed'));
        };
        const bootKick = setTimeout(run, 30_000);
        bootKick.unref();
        const sendLimitTimer = setInterval(run, 5 * 60_000);
        sendLimitTimer.unref();
        app.addHook('onClose', () => {
          clearTimeout(bootKick);
          clearInterval(sendLimitTimer);
        });
      }

      // Mail monitoring: publish mail-server-up + outbound
      // queue-depth first-party gauges every 60s (feeds the mail-server-
      // down / mail-queue-backlog alert rules on the already-scraped
      // :9090 /metrics — no Stalwart scrape/port change), and run the
      // hourly DNSBL blocklist watch that alerts an admin when a sending
      // IP is listed. Both degrade to a logged skip when mail is absent.
      //
      // The health WATCH is a third, separate thing from the two
      // above: the collector publishes gauges, the blocklist watch alerts on
      // DNSBL listings, and neither evaluated the health COMPONENTS (pod, JMAP,
      // RocksDB, cert, ports, deliverability) outside the on-demand admin
      // modal. A cluster could serve a self-signed cert on 465/993 with nothing
      // reaching any notification channel.
      {
        const { startMailHealthCollector } = await import('./modules/mail-events/mail-health-collector.js');
        const { startMailBlocklistScheduler } = await import('./modules/mail-admin/blocklist-scheduler.js');
        const { startMailHealthScheduler } = await import('./modules/mail-admin/health-scheduler.js');
        const stopMailHealth = startMailHealthCollector(app.db, app.log);
        const stopBlocklist = startMailBlocklistScheduler(app.db, app.log, {
          kubeconfigPath: process.env.KUBECONFIG_PATH,
        });
        const stopHealthWatch = startMailHealthScheduler(app.db, app.log, {
          kubeconfigPath: process.env.KUBECONFIG_PATH,
        });
        // A new mail standby's first copy, followed in the Task Center.
        const { startStandbyPrepareWatch } = await import('./modules/mail-admin/standby-prepare-task.js');
        const stopStandbyPrepareWatch = startStandbyPrepareWatch(app.db, app.log, {
          kubeconfigPath: process.env.KUBECONFIG_PATH,
        });
        app.addHook('onClose', () => {
          stopMailHealth();
          stopBlocklist();
          stopHealthWatch();
          stopStandbyPrepareWatch();
        });
      }

      // Per-node traffic counters (firewall-reconciler ConfigMaps) → /metrics,
      // so the Traffic tab can split node-to-node from internet traffic.
      try {
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        const { startNodeTrafficCollector } = await import('./modules/traffic/node-traffic-collector.js');
        const stopNodeTraffic = startNodeTrafficCollector(createK8sClients(process.env.KUBECONFIG_PATH), app.log);
        app.addHook('onClose', () => stopNodeTraffic());
      } catch (err) {
        app.log.warn({ err }, 'node-traffic-collector not started');
      }

      // Custom-deployment auto-update (ADR-036): hourly same-tag re-pull for
      // single-container deployments the tenant opted in. Never changes the
      // pinned tag; rolls back and disables itself if the new image does not
      // start. Needs a k8s client — skipped entirely without one (local dev).
      {
        try {
          const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
          const { startAutoUpdateScheduler } = await import('./modules/custom-deployments/auto-update-scheduler.js');
          const k8s = createK8sClients(process.env.KUBECONFIG_PATH);
          const stopAutoUpdate = startAutoUpdateScheduler(app.db, k8s, app.log, {
            // Same key the PAT store uses (routes.ts pull-credentials path).
            // Absent → private-registry digest checks are skipped, public
            // images still work.
            encryptionKey: process.env.PLATFORM_ENCRYPTION_KEY,
          });
          app.addHook('onClose', () => { stopAutoUpdate(); });
        } catch (err) {
          app.log.warn({ err }, 'custom-deployment auto-update scheduler not started (no k8s client)');
        }
      }

      // Image-pull Secret self-heal. The credential ROW travels in a tenant
      // bundle; the `image-pull-<id>` dockerconfigjson Secret does not — so
      // after a restore (or a namespace recreation, or a hand-deleted Secret)
      // the row is there and the Secret is gone, and the Pod hits
      // ImagePullBackOff referencing something that no longer exists.
      // `deployToCluster` rebuilds it on every deploy, which covers the happy
      // path; this covers everything that is not a deploy.
      //
      // One sweep at startup, then hourly. Idempotent and read-mostly: it only
      // writes when a Secret is actually missing.
      {
        try {
          const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
          const { reconcilePullSecrets } = await import('./modules/custom-deployments/pull-secret-reconciler.js');
          const k8s = createK8sClients(process.env.KUBECONFIG_PATH);
          const sweep = async (): Promise<void> => {
            try {
              const s = await reconcilePullSecrets(app.db, k8s);
              // Only log when there was something to do — an hourly "0 of 0"
              // is noise that trains operators to ignore the line.
              if (s.repaired > 0 || s.failures.length > 0) {
                app.log.info({
                  module: 'pull-secret-reconciler',
                  examined: s.examined,
                  repaired: s.repaired,
                  skipped: s.skipped,
                  failures: s.failures,
                }, 'image-pull Secret reconcile');
              }
            } catch (err) {
              app.log.warn({ module: 'pull-secret-reconciler', err }, 'image-pull Secret reconcile failed');
            }
          };
          void sweep();
          const pullSecretTimer = setInterval(() => { void sweep(); }, 60 * 60 * 1000);
          pullSecretTimer.unref();
          app.addHook('onClose', () => { clearInterval(pullSecretTimer); });
        } catch (err) {
          app.log.warn({ err }, 'image-pull Secret reconciler not started (no k8s client)');
        }
      }

      // Mail archive scheduler — ticks every 60s, fires
      // startMailArchive({ mode: 'no_downtime' }) when the
      // operator-configured interval (system_settings.mail_archive_
      // schedule_interval) is due. Conditional-claim UPDATE on
      // mail_archive_last_scheduled_run_at ensures only one of the
      // 3 platform-api replicas fires each scheduled run.
      //
      // Also reconciles abandoned runs (rows in non-terminal state
      // whose Job no longer exists) on every tick. Catches the case
      // where a prior platform-api pod was OOM-killed mid-run and the
      // operator's progress modal would otherwise spin forever.
      //
      // DORMANT: the mail archive is switched off (mail-admin/archive-dormant.ts),
      // so this timer is never started.
      if (MAIL_ARCHIVE_ENABLED) {
        const mailArchiveTimer = setInterval(async () => {
          try {
            const { maybeFireArchiveSchedule } = await import('./modules/mail-admin/archive-schedule.js');
            const { startMailArchive, reconcileAbandonedArchiveRuns } = await import('./modules/mail-admin/archive.js');
            const cfg = app.config as Record<string, unknown>;
            const kubeconfigPath = cfg.KUBECONFIG_PATH as string | undefined;
            const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
            const k8s = createK8sClients(kubeconfigPath);
            await reconcileAbandonedArchiveRuns(
              { ...k8s, db: app.db, kubeconfigPath, userId: 'archive-reconciler' },
              { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) },
            ).catch((err) => app.log.warn({ err }, '[archive-reconciler] tick error'));
            await maybeFireArchiveSchedule(
              app.db,
              () => startMailArchive(
                { ...k8s, db: app.db, kubeconfigPath, userId: 'archive-scheduler' },
                { mode: 'no_downtime' },
              ),
              { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) },
            );
          } catch (err) {
            app.log.warn({ err }, '[archive-scheduler] tick error');
          }
        }, 60_000);
        app.addHook('onClose', () => clearInterval(mailArchiveTimer));
      }

      // Storage lifecycle: snapshot expiry + weekly audit report.
      // Needs a K8sClients handle for the audit path (`du -sb` exec
      // into each tenant's file-manager sidecar).
      try {
        const { createK8sClients: createK8s } = await import('./modules/k8s-provisioner/k8s-client.js');
        const storageK8s = createK8s(kubeconfigPath);
        const storageLifecycleHandle = startStorageLifecycleScheduler(app.db, storageK8s, app.config as Record<string, unknown>);

        // Keep the DISCOVERED ingress addresses in step with live node state
        // (5 min, matching the ingress-external-ips CronJob so both views of
        // "which nodes serve ingress" converge at the same rate). Writes only
        // the discovered keys — an operator override always wins — and never
        // touches tenant DNS: apex repair stays operator-invoked.
        const ingressNodeScheduler = startIngressNodeScheduler(app.db, storageK8s, { log: app.log });
        app.addHook('onClose', () => ingressNodeScheduler.stop());
        app.addHook('onClose', () => storageLifecycleHandle.stop());

        // Phase 5: lifecycle-hook retry tick. Drains failed
        // tenant_lifecycle_hook_runs rows whose next_attempt_at has
        // passed. Per-hook circuit-breaker bounded in-memory.
        const { startLifecycleHookRetryScheduler } = await import('./modules/tenant-lifecycle/scheduler.js');
        const lifecycleRetryStop = startLifecycleHookRetryScheduler(app.db, storageK8s);
        app.addHook('onClose', () => lifecycleRetryStop());

        // Tenant on-server volume snapshots: reap any past their
        // (admin-set) expiry. On-server only — deletes the VolumeSnapshot
        // CR + the DB row; the Longhorn snapshot cascades.
        const { startTenantSnapshotReaper } = await import('./modules/tenant-snapshots/scheduler.js');
        const snapshotReaperHandle = startTenantSnapshotReaper(app.db, kubeconfigPath);
        app.addHook('onClose', () => snapshotReaperHandle.stop());

        // Longhorn recurring-job convergence. Keeps the platform database in
        // the `system-critical` group (Longhorn copies a PVC's membership
        // labels onto a volume at provision time and never again, so the CNPG
        // inheritedMetadata label alone does not reach an existing volume),
        // and clears scheduled snapshots left on volumes their job no longer
        // covers — bare Snapshot CRs that no panel lists and no reaper sees.
        const { startLonghornRecurringJobReconciler } = await import('./modules/longhorn-recurring-jobs/scheduler.js');
        const longhornJobsHandle = startLonghornRecurringJobReconciler(app.db, app.log, kubeconfigPath);
        app.addHook('onClose', () => longhornJobsHandle.stop());
      } catch (err) {
        app.log.warn({ err }, 'storage-lifecycle / lifecycle-retry scheduler: startup skipped');
      }

      // Tenant Backup retention sweeper — deletes expired bundles
      // on the off-site target + GCs stuck `running` bundles older
      // than 24h. 5-min tick; first sweep fires immediately.
      try {
        const retentionTimer = startRetentionScheduler(app);
        app.addHook('onClose', () => clearInterval(retentionTimer));
      } catch (err) {
        app.log.warn({ err }, 'tenant-backup retention: scheduler startup skipped');
      }

      // Restic reclamation sweeper (ADR-048). The sweeper above deletes the
      // per-bundle directory and flips the row to 'expired'; until this
      // shipped, NOTHING ever ran `restic forget`/`prune`, so the `files` and
      // `mailboxes` snapshots — the bulk of the data — were retained forever
      // and the 30-day retention promise was not kept for tenant content.
      // Reconciles repo contents against live bundles, so it also reclaims
      // snapshots orphaned by past expiries and hard-deletes. 6-hour cadence.
      try {
        const { startResticRetentionScheduler } = await import('./modules/tenant-bundles/restic-retention.js');
        const resticRetention = startResticRetentionScheduler(app);
        app.addHook('onClose', () => resticRetention.stop());
      } catch (err) {
        app.log.warn({ err }, 'restic retention: scheduler startup skipped');
      }

      // Legacy per-tenant scheduler retired. The global
      // scheduler (startGlobalBundleScheduler below) replaces it —
      // single cron drives bundles for every eligible tenant. The
      // legacy tenant_backup_schedules table is dropped in migration
      // 0034. Keep the import path alive so `await import('./schedule.js')`
      // inside global-scheduler can still resolve `runOneScheduledBundle`.

      // Phase A.4 of the backup UI consolidation: system-wide
      // tenant-bundle scheduler. Reads backup_schedules.tenant_bundle
      // and iterates all tenants whose plan (or per-tenant override)
      // sets include_in_scheduled_bundles=TRUE. SYSTEM tenant
      // participates. Coexists with the legacy per-tenant scheduler
      // above for one release; legacy rows still fire from there.
      try {
        const { startGlobalBundleScheduler } = await import('./modules/tenant-bundles/global-scheduler.js');
        const globalTimer = startGlobalBundleScheduler(app);
        app.addHook('onClose', () => clearInterval(globalTimer));
      } catch (err) {
        app.log.warn({ err }, 'tenant-bundle global scheduler: startup skipped');
      }

      // Database backups overdue / working again: one alert per episode to
      // the admins and the tenant, from the status every bundle records
      // (database-backup-status/). 15-minute sweep on one replica.
      try {
        const { startDatabaseBackupStatusScheduler } = await import('./modules/database-backup-status/scheduler.js');
        const stopDbBackupSweep = startDatabaseBackupStatusScheduler(app.db);
        app.addHook('onClose', () => stopDbBackupSweep());
      } catch (err) {
        app.log.warn({ err }, 'database-backup-status: scheduler startup skipped');
      }

      // System Backup sweeper (Phase 2.4c) — orphan-pending flip
      // (>10 min) + 90-day retention purge of failed pg_dump rows.
      try {
        const { startSystemBackupSweeper } = await import('./modules/system-backup/sweeper.js');
        const sweepStop = startSystemBackupSweeper(app.db, app.log as unknown as {
          info: (...a: unknown[]) => void;
          warn: (...a: unknown[]) => void;
          error: (...a: unknown[]) => void;
        });
        app.addHook('onClose', () => sweepStop());
      } catch (err) {
        app.log.warn({ err }, 'system-backup sweeper: scheduler startup skipped');
      }

      // pg_dump scheduler removed. The pg_dump path is now
      // a super_admin-only operator tool for PG-major-version migrations
      // (curl POST /api/v1/system-backup/pg-dump). Scheduled exports are
      // no longer offered — barman-cloud base + WAL is the supported
      // day-to-day backup pathway. See docs/operations/PG_MAJOR_UPGRADE.md.


      // M12: DKIM rotation scheduler removed. Stalwart 0.16 manages DKIM
      // key generation and rotation natively. Platform now reads DKIM
      // status read-only from Stalwart's dnsZoneFile via JMAP.

      // Stalwart 0.16 principals-sync: reconciles platform mailbox +
      // email_domain mirror rows against Stalwart's JMAP principal store.
      // Disabled by STALWART_PRINCIPALS_SYNC_DISABLE=true.
      if (process.env.STALWART_PRINCIPALS_SYNC_DISABLE !== 'true') {
        // Provide a CoreV1Api so the sync can read the master-user FQDN from
        // mail-secrets (the webmail master-user drift detector). Best-effort —
        // without a kubeconfig the detector simply skips (no false alarm).
        let syncCore: import('@kubernetes/client-node').CoreV1Api | null = null;
        try {
          const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
          const kubePath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
          syncCore = createK8sClients(kubePath).core;
        } catch (err) {
          app.log.warn({ err: err instanceof Error ? err.message : String(err) },
            'principals-sync: k8s client init failed — webmail master-user detector disabled');
        }
        const principalsSyncHandle = createPrincipalsSyncScheduler(app.db, { core: syncCore });
        principalsSyncHandle.start();
        app.addHook('onClose', () => { principalsSyncHandle.stop(); });
      }

      // Stalwart never deletes an expired login password (app password) — one
      // given an expiry date, or an "Open webmail" session Bulwark leaves on
      // the mailbox unless the user signs out. Hourly, one replica. No
      // mailboxes, no calls.
      const { startLoginPasswordReaper } = await import('./modules/login-passwords/login-password-reaper.js');
      const loginPasswordReaperHandle = startLoginPasswordReaper(app.db);
      app.addHook('onClose', () => loginPasswordReaperHandle.stop());

      // Multi-host isolation remediation (ADR-059 amendment).
      //
      // Instances deployed before per-folder mounts keep the whole tenant
      // volume mounted, and instances created while the catalog shipped a
      // blank PHP_DISABLE_FUNCTIONS default keep exec available on a pod that
      // can see their neighbours. Neither is repaired by anything else:
      // `ensureSiteMounts` runs only on a route change, and there is no
      // periodic multi-host reconcile — so an untouched instance would stay
      // exposed while the release notes said otherwise.
      //
      // Detached and best-effort: it must never delay or fail startup. Each
      // remediation is a redeploy, so it restarts the affected pods once.
      void (async () => {
        try {
          const { remediateMultihostDeployments } = await import('./modules/deployments/multihost-remediation.js');
          const { redeployWithCurrentConfig } = await import('./modules/deployments/service.js');
          const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
          let k8sForRemediation;
          try {
            k8sForRemediation = createK8sClients(process.env.KUBECONFIG_PATH);
          } catch {
            return; // no cluster access (local dev) — nothing to remediate
          }
          // One boot sweep per rollout: every replica boots and each redeployed
          // every unremediated instance. The first booting replica claims the
          // sweep for 30 min; the others skip it.
          // No later try: refused means another replica is sweeping, and the
          // report below must come from the run that made it.
          const leased = await withSchedulerLease(app.db, 'multihost-remediation-boot', 30 * 60_000, () => remediateMultihostDeployments(
            app.db, k8sForRemediation, redeployWithCurrentConfig as never, app.log as never,
          ), { startupRetry: false });
          if (!leased.ran) return;
          const report = leased.value;
          if (report.remediated.length > 0 || report.failed.length > 0) {
            app.log.warn({ ...report }, 'multihost: isolation remediation sweep finished');
          } else if (report.scanned > 0 && report.notFound.length === report.scanned) {
            // Every row had no workload to look at. That is not a clean sweep,
            // it is a sweep that examined nothing — which is exactly how a
            // wrongly-composed namespace looked for its entire existence.
            app.log.warn({ ...report }, 'multihost: remediation sweep INSPECTED NOTHING — every workload was absent');
          } else {
            app.log.info(
              { scanned: report.scanned, notFound: report.notFound.length },
              'multihost: all instances already isolated',
            );
          }
        } catch (err) {
          app.log.error({ err }, 'multihost: isolation remediation sweep failed to run');
        }
      })();

      // Phase 3 T2.1: IMAPSync reconciler. Polls active K8s Jobs
      // and writes terminal status + log tail back to the DB.
      // Round-4 Phase 2: also start the webmail cert reconciler so
      // pending Certificates promote to ready as cert-manager
      // catches up.
      try {
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        const kubePath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
        const k8sForImapsync = createK8sClients(kubePath);
        const imapsyncTimer = startImapSyncReconciler(app.db, k8sForImapsync);
        app.addHook('onClose', () => clearInterval(imapsyncTimer));

        const { startWebmailReconciler, stopWebmailReconciler } = await import(
          './modules/email-domains/webmail-reconciler.js'
        );
        const webmailReconTimer = startWebmailReconciler(app.db, k8sForImapsync);
        app.addHook('onClose', () => stopWebmailReconciler(webmailReconTimer));

        // ADR-039 Phase 10: webmail engine mutex reconciler.
        //
        // update: was a boot-only one-shot; now scheduled on
        // a 5-min tick (`startWebmailRouterReconciler`) so the IR + Pod
        // mutex auto-recover from drift (Flux re-apply, kubectl edit,
        // storage-policy annotation churn). The scheduler fires once
        // immediately via setImmediate so cold-start convergence is the
        // same speed as the previous boot-block. PATCH-time engine
        // flips now run through the task-center handler in
        // webmail-settings/routes.ts which calls the same reconcilers
        // directly for instant progress feedback.
        try {
          const { startWebmailRouterReconciler } = await import(
            './modules/webmail-router/scheduler.js'
          );
          const webmailRouterHandle = startWebmailRouterReconciler(
            app.db,
            { custom: k8sForImapsync.custom, apps: k8sForImapsync.apps, core: k8sForImapsync.core },
            app.log,
          );
          app.addHook('onClose', () => webmailRouterHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'webmail-router: scheduler start failed (non-blocking)',
          );
        }

        // webmail feature-visibility CSS reconciler.
        // Reads platform_settings.webmail_show_{contacts,calendar,files}
        // + writes the `mail/webmail-feature-overrides` ConfigMap +
        // stamps Bulwark/Roundcube Deployment annotations so rolling
        // restarts pick up CSS content changes. 5-min tick; PATCH
        // /admin/webmail-settings also triggers an immediate pass
        // inline. Non-blocking on failure.
        try {
          const { startWebmailFeatureCssReconciler } = await import(
            './modules/webmail-feature-css/scheduler.js'
          );
          const featureCssHandle = startWebmailFeatureCssReconciler(
            app.db,
            { core: k8sForImapsync.core, apps: k8sForImapsync.apps },
            app.log,
          );
          app.addHook('onClose', () => featureCssHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'webmail-feature-css: scheduler start failed (non-blocking)',
          );
        }

        // cluster-trusted-proxies reconciler. Reads
        // cluster_trusted_proxy_ranges + platform_settings (k3s pod/svc
        // CIDRs) → materialises ConfigMap `platform/cluster-trusted-
        // proxies` (nginx snippet + CSV) + JSON-patches Traefik DS
        // forwardedHeaders.trustedIPs args + stamps admin/tenant panel
        // pod-template hash annotation for rolling restart. 5-min tick;
        // POST/DELETE routes also fire inline. Non-blocking on failure.
        try {
          const { startClusterTrustedProxiesReconciler } = await import(
            './modules/cluster-trusted-proxies/scheduler.js'
          );
          const trustedProxiesHandle = startClusterTrustedProxiesReconciler(
            app.db,
            { core: k8sForImapsync.core, apps: k8sForImapsync.apps },
            app.log,
          );
          app.addHook('onClose', () => trustedProxiesHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'cluster-trusted-proxies: scheduler start failed (non-blocking)',
          );
        }

        // Roundcube DB password self-healer. If the
        // password in `mail/mail-secrets.ROUNDCUBEMAIL_DB_PASSWORD`
        // drifts from what's set on the `roundcube` Postgres role,
        // Roundcube can't authenticate and the webmail page renders
        // a 500. Boot once + every 5 min reconciles by ALTER ROLE
        // ... PASSWORD '<secret>' on the CNPG primary pod via exec.
        // Non-blocking — failure logs a warning.
        try {
          const { startRoundcubeDbReconciler } = await import(
            './modules/roundcube-db-reconciler/reconciler.js'
          );
          const k8sNode2 = await import('@kubernetes/client-node');
          const kc2 = new k8sNode2.KubeConfig();
          if (kubePath) kc2.loadFromFile(kubePath);
          else kc2.loadFromCluster();
          const rcDbHandle = startRoundcubeDbReconciler(
            k8sForImapsync.core,
            kc2,
            app.log,
          );
          app.addHook('onClose', () => rcDbHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'roundcube-db-reconciler: failed to start (non-blocking)',
          );
        }

        // R35: CrowdSec LAPI Postgres provisioner. Ensures the crowdsec
        // role + database exist in CNPG and that the credentials Secret the
        // LAPI's init container reads is present. Non-blocking — a cluster
        // without CNPG, or with the LAPI still on SQLite, is unaffected.
        try {
          const { startCrowdsecDbReconciler } = await import(
            './modules/crowdsec-db/reconciler.js'
          );
          const k8sNodeCs = await import('@kubernetes/client-node');
          const kcCs = new k8sNodeCs.KubeConfig();
          if (kubePath) kcCs.loadFromFile(kubePath);
          else kcCs.loadFromCluster();
          const csDbHandle = startCrowdsecDbReconciler(
            app.db,
            k8sForImapsync.core,
            kcCs,
            app.log as unknown as Pick<Console, 'info' | 'warn' | 'error'>,
          );
          app.addHook('onClose', () => csDbHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'crowdsec-db reconciler: failed to start (non-blocking)',
          );
        }

        // R36: database connection-isolation converger. Revokes the PUBLIC
        // CONNECT blanket on every database in the CNPG cluster and grants
        // CONNECT explicitly to each owner plus the CNPG metrics exporter —
        // which connects to EVERY database (pg_extensions carries
        // target_databases: ['*']), so the grant is what keeps the revoke from
        // silently breaking metrics collection. Non-blocking: a cluster whose
        // CNPG primary is not up yet converges on the next tick.
        try {
          const { startDbIsolationReconciler } = await import(
            './modules/db-isolation/reconciler.js'
          );
          const k8sNodeDbIso = await import('@kubernetes/client-node');
          const kcDbIso = new k8sNodeDbIso.KubeConfig();
          if (kubePath) kcDbIso.loadFromFile(kubePath);
          else kcDbIso.loadFromCluster();
          const dbIsoHandle = startDbIsolationReconciler(
            k8sForImapsync.core,
            kcDbIso,
            app.log,
          );
          app.addHook('onClose', () => dbIsoHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'db-isolation reconciler: failed to start (non-blocking)',
          );
        }

        // R-X8: mail-restic via shim reconciler. Owns the mail-restic
        // Secret when the 3-class `mail` shim binding is set; defers
        // to legacy mail-target-sync when only `system_mail` is bound.
        try {
          const { startMailResticShimReconciler } = await import(
            './modules/backup-rclone-shim/mail-restic-scheduler.js'
          );
          const mailResticHandle = startMailResticShimReconciler(
            app.db,
            { core: k8sForImapsync.core },
            app.log,
          );
          app.addHook('onClose', () => mailResticHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'mail-restic-shim: scheduler start failed (non-blocking)',
          );
        }

        // R-X7: etcd-snap-via-shim CronJob suspend toggle reconciler.
        // Toggles spec.suspend on the static CronJob based on the
        // SYSTEM-class shim target binding. 5-min tick, non-blocking
        // on failure.
        try {
          const { startEtcdCronJobReconciler } = await import(
            './modules/backup-rclone-shim/etcd-cronjob-scheduler.js'
          );
          const etcdHandle = startEtcdCronJobReconciler(
            app.db,
            { batch: k8sForImapsync.batch },
            app.log,
          );
          app.addHook('onClose', () => etcdHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'etcd-cronjob: scheduler start failed (non-blocking)',
          );
        }

        // DR-CronJob bridge (secrets-bundle / cluster-state / audit).
        // Feeds the legacy backup-credentials consumers from the SYSTEM
        // shim binding so a shim-only cluster still runs its nightly
        // DR jobs; also surfaces Longhorn
        // recurring-backup jobs that fail for lack of a BackupTarget.
        try {
          const { startDrCronJobsReconciler } = await import(
            './modules/backup-rclone-shim/dr-cronjobs-scheduler.js'
          );
          const drHandle = startDrCronJobsReconciler(
            app.db,
            {
              core: k8sForImapsync.core,
              batch: k8sForImapsync.batch,
              custom: k8sForImapsync.custom,
            },
            app.log,
          );
          app.addHook('onClose', () => drHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'dr-cronjobs: scheduler start failed (non-blocking)',
          );
        }

        // DR cadence reconciler — makes the backup_schedules rows for the
        // etcd snapshot upload, the secrets bundle, the cluster-state dump
        // and the Postgres base backup actually drive their objects. Before
        // this the System Backups page rendered no schedule cards at all and
        // two of the rows it could edit (system_pitr, longhorn_recurring)
        // drove nothing whatsoever. Non-blocking: a cadence failure must
        // never keep the API from starting.
        try {
          const { startCadenceScheduler } = await import(
            './modules/backup-schedules/cadence/scheduler.js'
          );
          const cadenceHandle = startCadenceScheduler({
            db: app.db,
            clients: {
              batch: k8sForImapsync.batch as never,
              custom: k8sForImapsync.custom as never,
              // Retention for the Flux-owned DR jobs is delivered by a
              // ConfigMap the platform owns; without a core client the
              // cadence pass converges schedules only.
              core: k8sForImapsync.core as never,
            },
            log: app.log,
          });
          app.decorate('cadenceScheduler', cadenceHandle);
          app.addHook('onClose', () => cadenceHandle.stop());
        } catch (err) {
          app.log.warn({ err }, 'cadence: scheduler start failed (non-blocking)');
        }

        // stalwart-snapshot CronJob reconciler. Flips spec.suspend false
        // ONLY when a mail-class backup target is bound (no pointless
        // restic churn without a target), and SSA-asserts spec.schedule
        // (default */30, or the operator override) so the Flux
        // schedule-strip leaves a valid value → platform Kustomization
        // reaches Ready on fresh bootstrap. 5-min tick + cold-start kick,
        // non-blocking on failure.
        try {
          const { startMailSnapshotCronJobReconciler } = await import(
            './modules/mail-admin/snapshot-cronjob-scheduler.js'
          );
          const mailSnapHandle = startMailSnapshotCronJobReconciler(
            app.db,
            { batch: k8sForImapsync.batch },
            app.log,
            // R17.1: the firing engine spawns snapshot Jobs via
            // triggerMailSnapshot, which builds its own k8s clients.
            { kubeconfigPath: kubePath },
          );
          app.addHook('onClose', () => mailSnapHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'mail-snapshot-cronjob: scheduler start failed (non-blocking)',
          );
        }

        // Daily prune of the mail-snapshot repo. The snapshot Job only
        // forgets (RESTIC_PRUNE_MODE=platform in its template); reclaiming
        // runs here at most once per 24h across all replicas. Hourly tick,
        // first one 15 min after start. Non-blocking on failure.
        try {
          const { startMailSnapshotPruneScheduler } = await import(
            './modules/mail-admin/snapshot-prune.js'
          );
          const mailPruneHandle = startMailSnapshotPruneScheduler(
            app.db,
            k8sForImapsync.core,
            app.log,
          );
          app.addHook('onClose', () => mailPruneHandle.stop());
        } catch (err) {
          app.log.warn({ err }, 'mail-snapshot-prune: scheduler start failed (non-blocking)');
        }

        // What each backup target holds per class, and its free space —
        // rclone size/about against the target itself. 6-hour tick, leased;
        // the targets page can also measure one on demand.
        try {
          const { startTargetUsageScheduler } = await import('./modules/backup-config/target-usage.js');
          const encryptionKey = (app.config as Record<string, unknown>).PLATFORM_ENCRYPTION_KEY as string | undefined
            ?? process.env.PLATFORM_ENCRYPTION_KEY;
          if (encryptionKey) {
            const usageHandle = startTargetUsageScheduler({ db: app.db, encryptionKey, log: app.log });
            app.addHook('onClose', () => usageHandle.stop());
          }
        } catch (err) {
          app.log.warn({ err }, 'backup-target usage: scheduler start failed (non-blocking)');
        }

        // CPU cores are no longer a plan parameter (ADR-062): every tenant
        // still on the old reservation model is moved to CPU shares, one at a
        // time, with the same gated pipeline an operator's click runs.
        try {
          const { startCpuAutoMigrateScheduler } = await import('./modules/cpu-migration/auto-migrate.js');
          const cpuAutoHandle = startCpuAutoMigrateScheduler(app.db, k8sForImapsync, app.log);
          app.addHook('onClose', () => cpuAutoHandle.stop());
        } catch (err) {
          app.log.warn({ err }, 'cpu auto-migrate: scheduler start failed (non-blocking)');
        }

        // Days + keep-last for the DR artefacts (etcd snapshots, secrets
        // bundles, cluster-state dumps) on the system target. 5-min tick,
        // leased; the schedule route also runs it right after a save.
        try {
          const { startDrArtefactRetentionScheduler } = await import(
            './modules/backup-schedules/dr-artefact-retention.js'
          );
          const drRetentionHandle = startDrArtefactRetentionScheduler(app.db, k8sForImapsync.core, app.log);
          app.addHook('onClose', () => drRetentionHandle.stop());
        } catch (err) {
          app.log.warn({ err }, 'dr-artefact retention: scheduler start failed (non-blocking)');
        }

        // R-X6: postgres ObjectStore + ScheduledBackup reconciler.
        // Materialises the CNPG plugin-barman-cloud wiring whenever
        // the SYSTEM-class shim target binding changes. 5-min tick.
        // Non-blocking on failure.
        try {
          const { startPostgresObjectStoreReconciler } = await import(
            './modules/backup-rclone-shim/postgres-objectstore-scheduler.js'
          );
          const pgOsHandle = startPostgresObjectStoreReconciler(
            app.db,
            { core: k8sForImapsync.core, custom: k8sForImapsync.custom },
            app.log,
          );
          app.addHook('onClose', () => pgOsHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'postgres-objectstore: scheduler start failed (non-blocking)',
          );
        }

        // R-X4-followup: backup-rclone-shim config reconciler.
        // Reads platform/backup-target-key Secret + backup_target_assignments
        // rows for the three shim classes ('system','tenant','mail'),
        // renders rclone.conf + buckets.txt, materialises ConfigMap +
        // SSH-keys Secret + DaemonSet annotation. 5-min tick; idempotent
        // (inputHash comparison short-circuits on unchanged inputs).
        // Non-blocking on failure.
        try {
          const { startBackupRcloneShimReconciler } = await import(
            './modules/backup-rclone-shim/scheduler.js'
          );
          const shimHandle = startBackupRcloneShimReconciler(
            app.db,
            { core: k8sForImapsync.core, apps: k8sForImapsync.apps },
            (app.config as Record<string, unknown>).PLATFORM_ENCRYPTION_KEY as string | undefined
              ?? process.env.PLATFORM_ENCRYPTION_KEY
              ?? '0'.repeat(64),
            app.log,
          );
          app.addHook('onClose', () => shimHandle.stop());
        } catch (err) {
          app.log.warn(
            { err },
            'backup-rclone-shim: scheduler start failed (non-blocking)',
          );
        }

        // The read-only source shims a restore of a bundle on another backup
        // target starts (backup-source-shim/): removed once idle.
        try {
          const { startSourceShimSweeper } = await import('./modules/backup-source-shim/scheduler.js');
          const sweeper = startSourceShimSweeper(app.db, k8sForImapsync, app.log);
          app.addHook('onClose', () => sweeper.stop());
        } catch (err) {
          app.log.warn({ err }, 'backup-source-shim: sweeper start failed (non-blocking)');
        }

        // M1: node-role taxonomy. Upserts cluster_nodes from k8s every
        // 60s. Shares the same k8s tenant instance as mail reconcilers
        // to avoid re-reading the kubeconfig. Stops cleanly on app
        // close.
        const nodeSyncHandle = startNodeSyncReconciler(app.db, k8sForImapsync);
        app.addHook('onClose', () => nodeSyncHandle.stop());

        // Issue 3 fix: per-node Calico + Longhorn CSI health watcher.
        // Emits an admin notification on regression / recovery so a
        // worker that joined but never reached Ready surfaces in the
        // bell icon, not just on the Cluster Nodes page.
        const { startNodeHealthReconciler } = await import('./modules/cluster-health/scheduler.js');
        const nodeHealthHandle = startNodeHealthReconciler(app.db, k8sForImapsync);
        app.addHook('onClose', () => nodeHealthHandle.stop());

        // broader node-health-monitor — closes the
        // gaps the existing cluster-health reconciler doesn't cover:
        // host disk/memory/PID pressure, CSINode driver count vs
        // cluster baseline, recent pod-eviction-loop detection. Fires
        // when the kubelet hits any pressure condition or when a node
        // silently drops a CSI driver registration. Persists state in
        // node_health_state so transitions (not every tick) drive
        // notifications. See modules/node-health/.
        // SLO alert evaluator (ADR-051 phase 3): 60s lease-deduped tick
        // querying vmsingle; transitions notify via the notification
        // system. Zero extra pods — see modules/monitoring/.
        {
          const { startMonitoringEvaluator } = await import('./modules/monitoring/scheduler.js');
          const monitoringHandle = startMonitoringEvaluator(app.db, app.log, { k8s: k8sForImapsync });
          app.addHook('onClose', () => monitoringHandle.stop());
        }

        const { startNodeHealthScheduler } = await import('./modules/node-health/scheduler.js');
        const nodeHealthMonitorHandle = startNodeHealthScheduler(app.db, k8sForImapsync);
        app.addHook('onClose', () => nodeHealthMonitorHandle.stop());

        // Auto-repin: an HA-tier tenant pinned to a node that goes offline is
        // down even though its data has a replica on a healthy node. Clearing
        // the pin lets it reschedule. Local-tier tenants are never moved —
        // their only replica is on the dead node. 60s tick rather than the
        // node-health reconciler's 5 min, which took 4m20s to notice a dead
        // node during the drill.
        // Kill switch: AUTO_REPIN_HA_TENANTS=disable
        // Fast node-down watch — one listNode every 30s so an outage is
        // announced in ~30s instead of the reconciler's 4m20s. Shares the
        // reconciler's dedupeKey, so whichever fires first wins.
        const { startFastNodeDownWatch } = await import('./modules/node-health/fast-down-watch.js');
        const fastDownHandle = startFastNodeDownWatch({ db: app.db, k8s: k8sForImapsync });
        app.addHook('onClose', () => fastDownHandle.stop());

        const { startAutoRepinScheduler } = await import('./modules/tenant-health/scheduler.js');
        const autoRepinHandle = startAutoRepinScheduler({ db: app.db, k8s: k8sForImapsync });
        app.addHook('onClose', () => autoRepinHandle());

        // Tenant placement: where each tenant actually runs and keeps its data
        // versus its primary node, Longhorn storage failovers (salvages), and
        // the admin notifications for both. Reads the same fleet facts as the
        // outage view. Also runs the one-shot repair of node pins that
        // redeploys stripped (TENANT_PIN_REPAIR=disable to skip it).
        const { startPlacementReconciler } = await import('./modules/tenant-placement/reconciler.js');
        const placementHandle = startPlacementReconciler({ db: app.db, k8s: k8sForImapsync, logger: app.log });
        app.addHook('onClose', () => placementHandle());

        // Released-PV janitor — daily sweep reaping the CNPG-recreate
        // leak class only (Released platform/system-db-N PV with a Bound
        // successor; reclaimPolicy=Retain leaks one per instance
        // recreate). Everything else stays operator-driven via the
        // orphaned-volumes UI. See orphaned-volumes/janitor.ts.
        const pvJanitorHandle = startReleasedPvJanitor(app.db, k8sForImapsync);
        app.addHook('onClose', () => pvJanitorHandle.stop());

        // Mail-store reaper — every mail failover leaves the old local-path
        // PVC directory on the source node forever (six found on staging
        // after one day of drills). Nothing else reaps them: the standby
        // janitor only matches mail-stack-standby.deelected-*, and
        // orphaned-volumes looks at PV objects, not local-path directories
        // whose PV is already deleted. 48h grace so a failover stays
        // reversible by hand.
        const { startMailPvcReaper } = await import('./modules/mail-admin/mail-pvc-reaper.js');
        const mailPvcReaperHandle = startMailPvcReaper(app.db, k8sForImapsync);
        app.addHook('onClose', () => mailPvcReaperHandle.stop());

        // ADR-045 W14 follow-up: upgrade reconciler (MONITOR-ONLY). While an
        // upgrade is in flight (pending_update_version set) it advances the
        // post-flight convergence streak on a controlled cadence and notifies
        // admins if the upgrade is not converging (abort-recommended). Dormant
        // otherwise; single-flight across replicas via a DB lease. It applies
        // nothing itself — Apply and automatic updates (below) start runs.
        const { startUpgradeReconciler } = await import('./modules/platform-upgrades/scheduler.js');
        const upgradeReconcilerHandle = startUpgradeReconciler(app.db, k8sForImapsync);
        app.addHook('onClose', () => upgradeReconcilerHandle.stop());

        // ADR-064 §7: automatic updates — off unless an operator turns them on AND
        // sets a maintenance window. Applies verified stable, non-BREAKING releases
        // through the same run and pre-flight as Apply. Lease-guarded (one actor).
        const { startAutoUpdateScheduler } = await import('./modules/platform-upgrades/auto-update.js');
        const autoUpdateHandle = startAutoUpdateScheduler(app.db, k8sForImapsync);
        app.addHook('onClose', () => autoUpdateHandle.stop());

        // M13: storage-policy advisor — emit a one-time admin
        // notification when the cluster reaches >=3 Ready servers
        // and policy is still on 'local'. Idempotent across restarts
        // via platform_storage_policy.ha_recommendation_notified_at.
        const { startStoragePolicyAdvisor } = await import('./modules/platform-storage-policy/scheduler.js');
        const storageAdvisorHandle = startStoragePolicyAdvisor(app.db, k8sForImapsync);
        app.addHook('onClose', () => storageAdvisorHandle.stop());

        // Cluster-storage capacity reconciler — 5-min tick that emits
        // admin notifications when any node OR the cluster as a whole
        // crosses 80 % (warning) or 95 % (critical) commitPct. Catches
        // the failure mode where new tenant provisioning / Apply HA
        // scale-up SILENTLY fails because Longhorn precheck rejects
        // ("insufficient storage") before the operator notices the
        // cluster filled up.
        const { startCapacityReconciler } = await import('./modules/platform-storage-policy/capacity-reconciler.js');
        const capacityReconcilerHandle = startCapacityReconciler(app.db, k8sForImapsync);
        app.addHook('onClose', () => capacityReconcilerHandle.stop());

        // System pod placement: pin Helm-installed singletons (Longhorn
        // CSI controllers, Calico typha + kube-controllers, Longhorn UI)
        // to server-role nodes, scale Calico typha with HA size, and
        // keep every node's Longhorn disk reserve on the platform's rule
        // (disk-reserve.ts), so a node that joins later gets it too.
        const { startSystemPodPlacement } = await import('./modules/system-pod-placement/scheduler.js');
        const systemPodPlacementHandle = startSystemPodPlacement(app.db, k8sForImapsync);
        app.addHook('onClose', () => systemPodPlacementHandle.stop());

        // Backup-health: watches Jobs cluster-wide via the
        // insula.host/backup-health-watch=true label and
        // emits one notification per failed Job UID. Routes admin or
        // tenant_admin recipients per the optional tenant-id label.
        const { startBackupHealthScheduler } = await import('./modules/backup-health/scheduler.js');
        const backupHealthStop = startBackupHealthScheduler({
          db: app.db,
          batch: k8sForImapsync.batch,
        });
        app.addHook('onClose', () => backupHealthStop());

        // Tenant database logins: the platform's administrator login (socket-only
        // root, trust, pod-local Mongo root) and the tenant's own administrator
        // account, converted once and kept in shape every ten minutes
        // (deployments/db-admin-reconciler.ts).
        const encryptionKeyForDbAdmin = app.config?.PLATFORM_ENCRYPTION_KEY ?? process.env.PLATFORM_ENCRYPTION_KEY;
        if (encryptionKeyForDbAdmin) {
          const { startDatabaseAdminScheduler } = await import('./modules/deployments/db-admin-reconciler.js');
          const databaseAdminStop = startDatabaseAdminScheduler({
            db: app.db,
            k8s: k8sForImapsync,
            kubeconfigPath: (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined,
            encryptionKey: encryptionKeyForDbAdmin,
          });
          app.addHook('onClose', () => databaseAdminStop());
        } else {
          app.log.warn('[database-admin] PLATFORM_ENCRYPTION_KEY unset — tenant database logins are not reconciled');
        }

        // Private workers: which are connected, from each tenant's frps status
        // API (nothing else reports it), after a startup reconcile that brings
        // existing frps pods onto this release's spec.
        const { startPrivateWorkerConnectionPoller } = await import('./modules/private-workers/connection-poller.js');
        const privateWorkerPollStop = startPrivateWorkerConnectionPoller({ db: app.db, k8s: k8sForImapsync, log: app.log });
        app.addHook('onClose', () => privateWorkerPollStop());

        // Route sign-in gates: a startup pass brings every tenant's oauth2-proxy
        // onto this release's spec, then a leased pass every 10 minutes retries
        // one that failed to start (ingress-auth/scheduler.ts).
        const encryptionKeyForGates = app.config?.PLATFORM_ENCRYPTION_KEY ?? process.env.PLATFORM_ENCRYPTION_KEY;
        if (encryptionKeyForGates) {
          const { startSignInGateReconciler } = await import('./modules/ingress-auth/scheduler.js');
          const signInGateStop = startSignInGateReconciler({ db: app.db, k8s: k8sForImapsync, encryptionKey: encryptionKeyForGates, log: app.log });
          app.addHook('onClose', () => signInGateStop());
        }

        // Dead-pod sweep. Kubernetes garbage-collects terminal pods only past
        // --terminated-pod-gc-threshold (default 12500, unset here), so the
        // records accumulate monotonically: every node reboot adds a batch and
        // none ever leave. They hold no CPU, memory or scheduling capacity, but
        // they DO pin their container log directories on the node (~102 MB for
        // 43 records on production) and any scan that reads pods from
        // a list sees a workload that is not running.
        const { startPodPruneScheduler } = await import('./modules/pod-prune/scheduler.js');
        const podPruneStop = startPodPruneScheduler({
          db: app.db,
          clients: () => ({ core: k8sForImapsync.core, batch: k8sForImapsync.batch }),
          log: app.log,
        });
        app.addHook('onClose', () => podPruneStop());

        // Freshness sweep: the sibling watcher above sees FAILED Jobs. This
        // sees the absence of runs — a missed schedule leaves no Job behind,
        // so nothing that lists Jobs can ever detect it. Reads CronJob
        // spec.schedule + status.lastSuccessfulTime, so it does not depend on
        // the health-watch labels reaching the job template.
        const { startFreshnessSweep } = await import('./modules/backup-health/freshness-sweep.js');
        const freshnessStop = startFreshnessSweep({
          db: app.db,
          batch: k8sForImapsync.batch,
          // Reachability is checked on the TICK, not in the request path:
          // notifying from listMailBackups' route would tell an operator only
          // when someone already had the page open.
          listMailBackups: async () => {
            const { listMailBackups } = await import('./modules/mail-admin/backups.js');
            return listMailBackups({
              db: app.db,
              core: k8sForImapsync.core,
              batch: k8sForImapsync.batch,
            });
          },
          // The check follows the mail snapshot schedule — the same cron, toggle
          // and wall-clock zone the snapshot scheduler fires on.
          mailSchedule: async () => {
            const { resolveDesiredSchedule, resolveMailScheduleEnabled } = await import('./modules/mail-admin/snapshot-cronjob-reconciler.js');
            const { resolvePlatformTimeZone } = await import('./modules/system-settings/platform-timezone.js');
            const [cron, enabled, timeZone] = await Promise.all([
              resolveDesiredSchedule(app.db), resolveMailScheduleEnabled(app.db), resolvePlatformTimeZone(app.db),
            ]);
            return { cron, enabled, timeZone };
          },
        });
        app.addHook('onClose', () => freshnessStop());

        // Restore-cart cleanup: sweeps `status='draft'` carts older than
        // 7 days every 15 min. Tab-close orphans accumulate forever
        // otherwise. Cascade FK on restore_items takes care of items.
        // Non-draft carts are NEVER touched — the audit trail for a
        // destructive op stays forever.
        const { startCleanupDraftsScheduler } = await import('./modules/backup-restore/cleanup-drafts-scheduler.js');
        const cleanupDraftsStop = startCleanupDraftsScheduler({
          db: app.db,
          logger: {
            info: (msg, ctx) => app.log.info(ctx ?? {}, `restore-cart-cleanup: ${msg}`),
            warn: (msg, err) => app.log.warn({ err }, `restore-cart-cleanup: ${msg}`),
          },
        });
        app.addHook('onClose', () => cleanupDraftsStop());

        // Traefik response-buffer spool reaper.
        //
        // The `waf-body-limit` buffering middleware spools whole responses to
        // /tmp/temp-multibuf-* inside Traefik and does NOT remove them when the
        // client disconnects. That /tmp is an emptyDir on the NODE ROOT disk —
        // shared with k3s, etcd, containerd and Longhorn — so the leak ends in
        // DiskPressure, not just wasted space. Four abandoned downloads left
        // 2.68 GB on the reference cluster.
        //
        // Best-effort: without a kubeconfig the reaper simply never starts. A
        // missing client must not fail app boot over a cleanup sweep.
        try {
          const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
          const k8sNodeSpool = await import('@kubernetes/client-node');
          const spoolKubePath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
          const spoolCore = createK8sClients(spoolKubePath).core;
          const spoolKc = new k8sNodeSpool.KubeConfig();
          if (spoolKubePath) spoolKc.loadFromFile(spoolKubePath); else spoolKc.loadFromCluster();
          const { startIngressSpoolReaper } = await import('./modules/ingress-spool-reaper/scheduler.js');
          const spoolStop = startIngressSpoolReaper({
            core: spoolCore,
            exec: new k8sNodeSpool.Exec(spoolKc),
            logger: {
              info: (msg, ctx) => app.log.info(ctx ?? {}, `spool-reaper: ${msg}`),
              warn: (msg, err) => app.log.warn({ err }, `spool-reaper: ${msg}`),
            },
          });
          app.addHook('onClose', () => spoolStop());
        } catch (err) {
          app.log.warn({ err: err instanceof Error ? err.message : String(err) },
            'spool-reaper: k8s client init failed — Traefik spool sweep disabled');
        }

        // CNPG-backup-health: sister scheduler that watches CNPG Backup
        // CRs (postgresql.cnpg.io/v1, distinct from K8s batch/v1 Jobs)
        // and emits one admin notification per failed CR. Closes the
        // gap that let CNPG ScheduledBackup failures sit silent for
        // 24h — operators were only learning about them by visiting
        // the admin UI.
        const { startCnpgBackupHealthScheduler } = await import('./modules/cnpg-backup-health/scheduler.js');
        const cnpgBackupHealthStop = startCnpgBackupHealthScheduler({
          db: app.db,
          custom: k8sForImapsync.custom,
          core: k8sForImapsync.core,
        });
        app.addHook('onClose', () => cnpgBackupHealthStop());

        // What the SYSTEM backup class stores at its target, measured hourly
        // for the dashboard's Backups & DR card (DB-only reader).
        const { startSystemFootprintScheduler } = await import('./modules/system-backup/footprint-scheduler.js');
        const systemFootprintStop = startSystemFootprintScheduler({
          db: app.db,
          core: k8sForImapsync.core,
          custom: k8sForImapsync.custom,
          log: { warn: (msg, err) => app.log.warn({ err: err instanceof Error ? err.message : err }, msg) },
        });
        app.addHook('onClose', () => systemFootprintStop());

        // WAL-archive health: detect CNPG continuous-archiving FAILURE (a
        // configured backup target whose sink is unreachable → un-archived WAL
        // fills the volume), alert, and — as a last-resort safety — auto-disable
        // archiving (circuit-breaker) so the volume can never fill even if the
        // alerts go unseen for days (project_wal_archive_runaway_2026_06_02).
        const { startWalArchiveHealthScheduler } = await import('./modules/wal-archive-health/scheduler.js');
        const walArchiveHealthStop = startWalArchiveHealthScheduler({
          db: app.db,
          custom: k8sForImapsync.custom,
          log: app.log,
        });
        app.addHook('onClose', () => walArchiveHealthStop());

        // DR watcher: monitors active mail node health every 30s and triggers
        // restore-based auto-failover when auto_failover_enabled=true and the
        // active node has been NotReady for >= failover_threshold_seconds.
        const { startDrWatcher } = await import('./modules/mail-admin/dr-watcher.js');
        const drWatcherStop = startDrWatcher({
          db: app.db,
          core: k8sForImapsync.core,
          apps: k8sForImapsync.apps,
          batch: k8sForImapsync.batch,
          kubeconfigPath: kubePath,
          logger: {
            warn: (...args: unknown[]) => app.log.warn(args.join(' ')),
            info: (...args: unknown[]) => app.log.info(args.join(' ')),
          },
        });
        app.addHook('onClose', () => drWatcherStop());

        // Migration orphan reconciler — sweeps mail_migration_runs rows
        // older than 2h that are stuck in non-terminal state. Without
        // this, any platform-api restart mid-migration leaves a row
        // pinned in `running` forever and blocks every subsequent
        // migration with MAIL_MIGRATION_ALREADY_RUNNING. 5-min cadence
        // — orchestration is rare and 2h grace window is well past the
        // worst-case real run time.
        const migrationReconcilerTimer = setInterval(async () => {
          try {
            const { reconcileAbandonedMailMigrations } = await import('./modules/mail-admin/migration.js');
            await reconcileAbandonedMailMigrations(app.db, {
              info: (m) => app.log.info(m),
              warn: (m) => app.log.warn(m),
            });
          } catch (err) {
            app.log.warn({ err }, '[migration-reconciler] tick error');
          }
        }, 5 * 60_000);
        app.addHook('onClose', () => clearInterval(migrationReconcilerTimer));

        // Proxy-networks reconciler: keeps Stalwart's `proxyNetworks` on every
        // mail NetworkListener in sync with the cluster's server-role node IPs.
        // Required for haproxy DaemonSet (allServerNodes mode) to forward
        // connections with PROXY-v2 — Stalwart only honors PROXY-v2 frames
        // whose source IP is in proxyNetworks. Empty node sets are NEVER
        // pushed; see proxy-networks-reconciler.ts header for the security
        // rationale (defends against 0.0.0.0/0 IP-spoofing vulnerability).
        const { startProxyNetworksReconciler } = await import(
          './modules/mail-admin/proxy-networks-reconciler.js'
        );
        const proxyNetworksStop = startProxyNetworksReconciler({
          db: app.db,
          core: k8sForImapsync.core,
          kubeconfigPath: kubePath,
          logger: {
            warn: (...args: unknown[]) => app.log.warn(args.join(' ')),
            info: (...args: unknown[]) => app.log.info(args.join(' ')),
          },
        });
        app.addHook('onClose', () => proxyNetworksStop());

        // Stalwart Domain + Listener self-healing reconciler. Bridges the
        // gap when bootstrap.sh:configure_stalwart_full silently dropped
        // a step (or never ran), or when admin operator-edits the
        // mail_server_hostname and expects the cert / Stalwart Domain /
        // submission+imap+http-acme listeners to follow. Decouples mail
        // bring-up from NS-delegation status — ACME HTTP-01 only needs
        // the A record + port 80, not a full apex delegation. See
        // backend/src/modules/mail-admin/stalwart-domain-reconciler.ts
        // header for the full rationale.
        const { startStalwartDomainReconciler } = await import(
          './modules/mail-admin/stalwart-domain-reconciler.js'
        );
        const stalwartDomainStop = startStalwartDomainReconciler({
          core: k8sForImapsync.core,
          custom: k8sForImapsync.custom,
          db: app.db,
          kubeconfigPath: kubePath,
          logger: {
            warn: (...args: unknown[]) => app.log.warn(args.join(' ')),
            info: (...args: unknown[]) => app.log.info(args.join(' ')),
          },
        });
        app.addHook('onClose', () => stalwartDomainStop());

        // self-heal the stalwart-snapshot CronJob retention env
        // on startup so operator-set values in backup_schedules.mail take
        // effect even if a prior write completed before this PR shipped
        // (when the CronJob had hardcoded --keep-last 48). Fire-and-forget;
        // failures are non-fatal (CronJob may not exist yet on fresh installs).
        void (async () => {
          try {
            const { applyMailSnapshotRetention } = await import(
              './modules/mail-admin/snapshot-settings.js'
            );
            const r = await applyMailSnapshotRetention(app.db, { kubeconfigPath: kubePath });
            app.log.info(
              { retentionDays: r.retentionDays, retentionCount: r.retentionCount, patched: r.patched },
              'startup: applied mail snapshot retention to stalwart-snapshot CronJob env',
            );
          } catch (err) {
            app.log.warn({ err }, 'startup: applyMailSnapshotRetention failed (non-fatal)');
          }
        })();

        // IMAP-concurrency reverter: tenant-bundles capture + backup-restore
        // executors transiently elevate Stalwart's x:Imap.maxConcurrent from
        // 16 → 64 around mailbox Jobs to let imap-restore.py --workers 4
        // open four concurrent connections per user. This scheduler reverts
        // back to 16 when no mailbox Jobs are in-flight, so Stalwart sits at
        // its memory-conservative default during idle periods. Safe to run
        // on every replica — the reverter checks a DB-backed gauge before
        // writing. See backend/src/modules/mail-admin/imap-concurrency.ts.
        const { startImapConcurrencyReverter } = await import(
          './modules/mail-admin/imap-concurrency.js'
        );
        const imapConcurrencyStop = startImapConcurrencyReverter(app.db);
        app.addHook('onClose', () => imapConcurrencyStop());

        // DNS-resolver reconciler: keeps Stalwart's resolver at one in-flight
        // query. Two concurrent nameservers (every dual-stack pod has them)
        // trip a hickory-dns bug that fails DNSSEC validation on any chain
        // with a truncated answer — mail to .na/.org/.co.za stalled for days.
        // See backend/src/modules/mail-admin/dns-resolver-reconciler.ts.
        const { startDnsResolverReconciler } = await import(
          './modules/mail-admin/dns-resolver-reconciler.js'
        );
        const dnsResolverStop = startDnsResolverReconciler();
        app.addHook('onClose', () => dnsResolverStop());

        // App-password limit reconciler: keeps Stalwart's per-account limit at
        // 11 or more — 10 login passwords plus one "Open webmail" session.
        // Stalwart's default of 5 (expired ones counted) left mailboxes unable
        // to open webmail or take a new login password.
        // See backend/src/modules/mail-admin/app-password-limit-reconciler.ts.
        const { startAppPasswordLimitReconciler } = await import(
          './modules/mail-admin/app-password-limit-reconciler.js'
        );
        const appPasswordLimitStop = startAppPasswordLimitReconciler();
        app.addHook('onClose', () => appPasswordLimitStop());

        // Mail-task orphan reaper: mark stale 'running'
        // mail.migration / mail.port-exposure tasks as 'failed' on boot.
        // Without this, an orphaned task from a previous pod's
        // in-flight work blocks the next operator action (the
        // port-exposure DB-level guard refuses for up to 24h). Runs
        // BEFORE the port-exposure / placement reconcilers so they see
        // the cleaned state.
        // It reaps only rows whose owner is gone (no live liveness lease), so it
        // also runs periodically: an owner that dies after this replica booted
        // (the old pod of a rolling restart) is caught within the lease TTL.
        try {
          const { reapMailTaskOrphans, MAIL_TASK_REAPER_INTERVAL_MS } = await import(
            './modules/mail-admin/orphan-reaper.js'
          );
          const reapOnce = async (when: string): Promise<void> => {
            try {
              const reaped = await reapMailTaskOrphans(app.db);
              if (reaped.tasksReaped > 0 || reaped.runsReaped > 0) {
                app.log.warn({ ...reaped }, `mail-task orphan reaper: cleared rows whose owner is gone (${when})`);
              }
            } catch (err) {
              app.log.warn({ err }, `mail-task orphan reaper failed (${when}, non-fatal)`);
            }
          };
          await reapOnce('boot');
          const reaperTimer = setInterval(() => { void reapOnce('periodic'); }, MAIL_TASK_REAPER_INTERVAL_MS);
          reaperTimer.unref?.();
          app.addHook('onClose', () => clearInterval(reaperTimer));
        } catch (err) {
          app.log.warn({ err }, 'mail-task orphan reaper could not start (non-fatal)');
        }

        // Phase 2 streamline: on first install the DB default is
        // mailPortExposureMode='allServerNodes' but nothing has applied the
        // haproxy DaemonSet yet. Drive cluster state to match the DB value
        // once at startup. Idempotent — if state already matches, the calls
        // are no-ops. Fire-and-forget; failures get logged via the catch.
        const { ensureMailPortExposureApplied } = await import(
          './modules/mail-admin/port-exposure.js'
        );
        void ensureMailPortExposureApplied(app.db, { kubeconfigPath: kubePath })
          .catch((err: unknown) => {
            app.log.warn(
              { err },
              'mail port-exposure startup reconcile failed; cluster may drift from DB until next operator action',
            );
          });

        // A1 follow-up: ensure both stalwart-mail AND
        // bulwark Deployments are pinned to mailActiveNode on every
        // platform-api boot. Bulwark's static manifest dropped the
        // topologySpread + nodeSelector — without this reconciler a
        // fresh Bulwark pod would schedule on any node, breaking the
        // co-location invariant. Idempotent + fire-and-forget.
        const { ensureMailStackPlacementApplied } = await import(
          './modules/mail-admin/placement.js'
        );
        void ensureMailStackPlacementApplied(app.db, {
          kubeconfigPath: kubePath,
          logger: {
            warn: (...args: unknown[]) => app.log.warn(args.join(' ')),
          },
        }).then(async (added) => {
          // A standby labelled here (placement drifted while no API ran) has no
          // operator behind it: a system task every admin sees.
          if (added.length === 0) return;
          const { enrollStandbyPrepareTasks } = await import('./modules/mail-admin/standby-prepare-task.js');
          await enrollStandbyPrepareTasks(app.db, added, { userId: null }, app.log);
        }).catch((err: unknown) => {
          app.log.warn(
            { err },
            'mail-stack placement startup reconcile failed; bulwark + stalwart may not be co-located until next migration',
          );
        });
      } catch (err) {
        // Catch covers the entire mail-related scheduler block above
        // (mail-imapsync, mail-stats, cnpg-backup-health, dr-watcher,
        // proxy-networks-reconciler). One unavailable k8s tenant takes
        // them all down together — that's the trade-off for sharing
        // k8sForImapsync. The "schedulers not started" wording avoids
        // misattributing a failure to mail-imapsync specifically.
        app.log.warn(
          { err },
          'mail schedulers not started (imapsync, dr-watcher, proxy-networks reconciler) — k8s tenant unavailable',
        );
      }

      // Periodic deployment status reconciler — detects crashes, OOM, CrashLoopBackOff.
      // One replica runs it (lease): every tick lists every pod and Deployment in
      // the cluster, and three replicas doing that every 15 s was the largest
      // single source of apiserver traffic between the nodes.
      const reconcileInterval = setInterval(async () => {
        try {
          await withSchedulerLease(app.db, 'deployment-status-reconcile', 15_000 * 1.5, async () => {
            const kubePath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
            const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
            const { reconcileDeploymentStatuses } = await import('./modules/deployments/status-reconciler.js');
            const k8s = createK8sClients(kubePath);
            await reconcileDeploymentStatuses(app.db, k8s, app.log);
          }, { log: app.log });
        } catch (err) {
          app.log.warn({ err }, 'Deployment status reconciliation failed — skipping cycle');
        }
      }, 15_000); // Every 15 seconds
      app.addHook('onClose', () => clearInterval(reconcileInterval));
      app.addHook('onClose', async () => {
        const { stopWatchCaches } = await import('./shared/k8s-watch-cache.js');
        stopWatchCaches();
      });

      // Periodic certificate status reconciler — syncs cert-manager TLS
      // Secret metadata into the ssl_certificates DB table so the UI can
      // display real cert status without live K8s queries on every page load.
      // One replica runs it (lease) — it writes the DB, and every tick reads every
      // tenant namespace's Certificates and TLS Secrets.
      const certReconcileInterval = setInterval(async () => {
        try {
          const leased = await withSchedulerLease(app.db, 'certificate-status-reconcile', 60_000 * 1.5, async () => {
            const kubePath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
            const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
            const { reconcileCertificateStatuses } = await import('./modules/certificates/cert-reconciler.js');
            return reconcileCertificateStatuses(app.db, createK8sClients(kubePath));
          }, { log: app.log });
          if (!leased.ran) return;
          const result = leased.value;
          if (result.healedChallenges > 0) {
            // Deliberately WARN, not info: a wedged challenge means issuance
            // was stalled and an operator was waiting on a certificate that
            // could never arrive.
            app.log.warn(
              `Certificate reconciler: cleared ${result.healedChallenges} wedged ACME challenge(s)`,
            );
          }
          if (result.synced > 0) {
            app.log.info(`Certificate reconciler: synced ${result.synced}/${result.checked}`);
          }
          if (result.ingressRefreshed > 0) {
            app.log.info(`Certificate reconciler: rebuilt ingress for ${result.ingressRefreshed} tenant(s) after first issuance`);
          }
          if (result.unreachable) {
            // Distinct from per-domain errors on purpose: this is one outage,
            // and the count is what was left UNKNOWN rather than what failed.
            app.log.warn(
              { reason: result.unreachable.reason, unchecked: result.unreachable.unchecked },
              'Certificate reconciler: Kubernetes API unreachable — sweep abandoned, certificate status unknown',
            );
          } else if (result.errors.length > 0) {
            app.log.warn({ errors: result.errors }, 'Certificate reconciler had errors');
          }
        } catch (err) {
          app.log.warn({ err }, 'Certificate reconciler failed — skipping cycle');
        }
      }, 60_000); // Every 60 seconds
      app.addHook('onClose', () => clearInterval(certReconcileInterval));

      // WAF log scraper — reads ModSecurity events from NGINX Ingress Controller logs
      try {
        const kubePath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
        const { createK8sClients: createK8sForWaf } = await import('./modules/k8s-provisioner/k8s-client.js');
        const k8sForWaf = createK8sForWaf(kubePath);
        if (k8sForWaf) {
          const { startWafLogScraper } = await import('./modules/ingress-routes/waf-log-scraper.js');
          const wafScraperTimer = startWafLogScraper(app.db, k8sForWaf);
          app.addHook('onClose', () => clearInterval(wafScraperTimer));
        }
      } catch (err) {
        app.log.warn({ err }, 'WAF log scraper not started');
      }

      // F3 — CrowdSec auto-ban scheduler. Reads new waf_logs rows since
      // last watermark, groups by source_ip, evaluates threshold +
      // severity + excluded-rule filters, issues auto-bans via cscli.
      // Idempotent (LRU dedupe + watermark survives restart). Disabled-
      // mode still advances watermark so re-enabling doesn't process
      // a stale backlog.
      try {
        const { startCrowdsecAutobanScheduler } = await import('./modules/crowdsec-autoban/scheduler.js');
        const autobanTimer = startCrowdsecAutobanScheduler({
          db: app.db,
          kubeconfigPath: (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined,
          log: app.log,
        });
        app.addHook('onClose', () => clearInterval(autobanTimer));
      } catch (err) {
        app.log.warn({ err }, 'crowdsec-autoban scheduler not started');
      }

      // F4 — WAF rule exclusion reconciler. Renders the enabled
      // waf_rule_exclusions rows into the modsec-crs-exclusions-dynamic
      // ConfigMap + bumps a hash annotation on the modsec-crs Deployment
      // so it rolls. 5-min drift recovery; mutations also trigger inline
      // reconcile from the route handlers.
      try {
        const { startWafExclusionReconciler } = await import(
          './modules/waf-rule-exclusions/scheduler.js'
        );
        const { createK8sClients } = await import('./modules/k8s-provisioner/k8s-client.js');
        const wafExclK8s = createK8sClients(
          (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined,
        );
        const wafExclHandle = startWafExclusionReconciler(
          app.db,
          { core: wafExclK8s.core, apps: wafExclK8s.apps },
          app.log,
        );
        app.addHook('onClose', () => wafExclHandle.stop());
      } catch (err) {
        app.log.warn({ err }, 'waf-rule-exclusions scheduler not started');
      }

      // 24h CrowdSec stale-bouncer pruner. The Traefik bouncer plugin
      // doesn't send a stable name; CrowdSec auto-creates a new entry
      // per unique source IP, and pod restarts leave zombies behind.
      // 24h threshold is safely above updateIntervalSeconds=60s so no
      // live bouncer ever falls in scope.
      try {
        const { startCrowdsecBouncerPruneScheduler } = await import(
          './modules/security-hardening/crowdsec-bouncer-prune-scheduler.js'
        );
        const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
        const bouncerPruneHandle = startCrowdsecBouncerPruneScheduler(app.db, kubeconfigPath, app.log);
        app.addHook('onClose', () => bouncerPruneHandle.stop());
      } catch (err) {
        app.log.warn({ err }, 'crowdsec-bouncer-prune scheduler not started');
      }

      // 12h heartbeat — refreshes the platform-api bouncer's last_pull
      // so the 24h prune scheduler doesn't harvest us during idle
      // windows (no operator opening the Banned IPs tab for >24h).
      // Pairs with lapiGet's self-heal on 403 as belt-and-braces.
      try {
        const { startCrowdsecBouncerHeartbeatScheduler } = await import(
          './modules/security-hardening/crowdsec-bouncer-heartbeat-scheduler.js'
        );
        const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
        const bouncerHeartbeatHandle = startCrowdsecBouncerHeartbeatScheduler(kubeconfigPath, app.log);
        app.addHook('onClose', () => bouncerHeartbeatHandle.stop());
      } catch (err) {
        app.log.warn({ err }, 'crowdsec-bouncer-heartbeat scheduler not started');
      }

      // Daily prune of expired refresh tokens (Phase 3 split-token auth).
      // Keeps a 7-day forensic window after expiry; older rows are
      // hard-deleted to keep the table small. Failure is non-fatal.
      const refreshPruneInterval = setInterval(async () => {
        try {
          const { pruneExpiredRefreshTokens } = await import('./modules/auth/refresh-token-service.js');
          const removed = await pruneExpiredRefreshTokens(app.db);
          if (removed > 0) app.log.info(`refresh-token-prune: removed ${removed} expired rows`);
        } catch (err) {
          app.log.warn({ err }, 'refresh-token-prune failed — will retry tomorrow');
        }
      }, 24 * 60 * 60 * 1000); // 24h
      app.addHook('onClose', () => clearInterval(refreshPruneInterval));

      // Certificate download links are temporary (15 minutes to 24 hours):
      // delete the expired ones every few minutes, on one replica.
      {
        const { startCertTokenReaper } = await import('./modules/cert-download/token-reaper.js');
        const certTokenReaper = startCertTokenReaper(app.db, app.log);
        app.addHook('onClose', () => clearInterval(certTokenReaper));
      }

      // Hourly prune of expired passkey challenges + consumed tokens.
      // Both have 5-min TTL so the table grows fast under sustained
      // login traffic — hourly is plenty. Failure is non-fatal.
      const passkeyPruneInterval = setInterval(async () => {
        try {
          const { pruneExpiredChallenges, pruneExpiredConsumedTokens } = await import('./modules/auth/passkey-service.js');
          const ch = await pruneExpiredChallenges(app.db);
          const tk = await pruneExpiredConsumedTokens(app.db);
          if (ch > 0 || tk > 0) {
            app.log.info(`passkey-prune: removed ${ch} challenges + ${tk} consumed tokens`);
          }
        } catch (err) {
          app.log.warn({ err }, 'passkey-prune failed — will retry next hour');
        }
      }, 60 * 60 * 1000); // 1h
      app.addHook('onClose', () => clearInterval(passkeyPruneInterval));

      // Phase 3 — disk-pressure image watcher + Phase 2 kubelet-GC drift
      // detector. Both share a k8s tenant. Failures are non-fatal.
      try {
        const { createK8sClients: createK8sForWatcher } = await import('./modules/k8s-provisioner/k8s-client.js');
        const watcherKubePath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
        const watcherK8s = createK8sForWatcher(watcherKubePath);

        const pressureWatcher = startImagePressureWatcher(app.db, watcherK8s, app.log);
        app.addHook('onClose', () => pressureWatcher.stop());

        // Daily unused-image prune — steady-state hygiene below the
        // pressure thresholds (watcher 75%, kubelet GC 85%). See
        // storage/image-prune-scheduler.ts.
        const dailyImagePrune = startDailyImagePrune(watcherK8s, app.log, app.db);
        app.addHook('onClose', () => dailyImagePrune.stop());

        const gcReconciler = startKubeletGcReconciler(app.db, watcherK8s, app.log);
        app.addHook('onClose', () => gcReconciler.stop());

        // Durable eager-reap sweeper. scheduleReap() persists each pending reap
        // and also arms an in-process timer for latency; this tick is what makes
        // the work survive a restart. Without it, a platform-api roll inside the
        // 5-minute grace window dropped the reap silently — no image_reap_log
        // row, no retry (observed on DEV, where Flux rolls the pod on
        // every push). Claims are DELETE … RETURNING, so running on every
        // replica is safe.
        const reapSweeper = setInterval(() => {
          void runDueReaps(app.db, watcherK8s).catch((err: unknown) => {
            app.log.warn({ err }, 'image-reap sweeper tick failed');
          });
        }, REAP_SWEEP_INTERVAL_MS);
        reapSweeper.unref?.();
        app.addHook('onClose', () => clearInterval(reapSweeper));
        // Catch anything already overdue from a previous process at boot.
        void runDueReaps(app.db, watcherK8s).catch(() => undefined);
      } catch (err) {
        app.log.warn({ err }, 'image-pressure-watcher / kubelet-gc-reconciler: startup skipped');
      }

      // Domain verification cron — hourly DNS re-check with regression notifications.
      // Does not require k8s tenants; uses only DB + DNS resolution.
      //
      // Register the onClose hook SYNCHRONOUSLY with a closure that captures
      // the handle as it resolves — `addHook` after the server starts
      // listening throws FST_ERR_INSTANCE_ALREADY_LISTENING, which is what
      // happened on the first staging deploy of this feature.
      let verificationCronHandle: { stop: () => void } | null = null;
      app.addHook('onClose', () => verificationCronHandle?.stop());
      void startVerificationCron(app.db, app.log).then((handle) => {
        verificationCronHandle = handle;
      }).catch((err) => {
        app.log.warn({ err }, 'verification-cron: startup failed');
      });

      // Auto-sync: fire a one-time catalog sync for every active repo that has
      // never been synced (last_synced_at IS NULL). This ensures that on a
      // fresh bootstrap the default catalog repo (seeded by db/seed.ts) is
      // populated without requiring an operator to trigger a manual sync.
      //
      // Safe with multiple platform-api replicas: syncCatalogRepo marks the
      // repo as "syncing" immediately and the underlying upsert is idempotent,
      // so concurrent runs are harmless (they just duplicate work).
      //
      // Fire-and-forget — errors land in the repo's last_error column and are
      // visible in the admin Catalog UI. Never crash the startup path.
      void (async () => {
        try {
          const { autoSyncUnsyncedRepos } = await import('./modules/catalog/service.js');
          const queued = await autoSyncUnsyncedRepos(app.db);
          if (queued > 0) {
            app.log.info(`[catalog-auto-sync] Queued initial sync for ${queued} unsynced repo(s)`);
          }
        } catch (err) {
          app.log.warn({ err }, '[catalog-auto-sync] startup hook failed');
        }
      })();

      // Daily sync of every repository with auto-sync on (hourly tick, one
      // replica). onClose is registered now: addHook after listen throws.
      let catalogAutoSyncHandle: { stop: () => void } | null = null;
      app.addHook('onClose', () => catalogAutoSyncHandle?.stop());
      void import('./modules/catalog/auto-sync.js').then(({ startCatalogAutoSync }) => {
        catalogAutoSyncHandle = startCatalogAutoSync(app.db, app.log);
      }).catch((err) => {
        app.log.warn({ err }, 'catalog-auto-sync: scheduler start failed');
      });

      app.addHook('onClose', async () => { await closeRedis(); });
    });
  }

  return app;
}
