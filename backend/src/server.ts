import { loadConfig } from './config/index.js';
import { primeDnsResolverCache } from './modules/dns-resolver/service.js';
import { getDb, getPool, closeDb, startDbServerWatch } from './db/index.js';
import { buildApp } from './app.js';
import { suspendExpiredTenants } from './modules/subscriptions/expiry-checker.js';
import { runAutoUpgradePass } from './modules/deployments/auto-upgrade-cron.js';
import { createK8sClients } from './modules/k8s-provisioner/k8s-client.js';
import { bootstrapSystemTenant } from './modules/system-tenant/bootstrap.js';
import { persistInstalledVersion } from './modules/platform-updates/service.js';
import { reconcileReleaseSourceAtStartup } from './modules/release-source/routes.js';
import { runExclusive } from './shared/exclusive-run.js';
import { releaseAllSchedulerLeases, setAbandonedRunReporter, withSchedulerLease } from './shared/scheduler-lease.js';
import { installK8sConnectionPool } from './shared/k8s-connection-pool.js';

const config = loadConfig();

// Before anything builds a KubeConfig: every Kubernetes API request in this
// process shares pooled keep-alive connections instead of a fresh TLS
// handshake per call (see shared/k8s-connection-pool.ts).
installK8sConnectionPool();
const db = getDb(config.DATABASE_URL);

// A scheduled job's run that never returns is given up by the lease helper,
// which frees the job and logs it. A job that hangs is not something an
// operator finds in a log, so it is also sent to the admins — once an hour
// per job at most, however often the job hangs again.
setAbandonedRunReporter(async ({ job, heldMs }) => {
  const { notifyAdminOperationalEvent } = await import('./modules/notifications/events.js');
  const waited = heldMs >= 7_200_000 ? `${Math.round(heldMs / 3_600_000)} hours` : `${Math.round(heldMs / 60_000)} minutes`;
  await notifyAdminOperationalEvent(db, 'platform', {
    subsystem: 'Background jobs',
    objectLabel: job,
    detail: `A run of the background job "${job}" did not finish within ${waited} and was given up. `
      + 'The job runs again on its schedule; the run given up may still be waiting inside the API process.',
    severityLabel: 'stuck',
    recommendedAction: 'If this repeats, the job is waiting on something that does not answer. '
      + 'Look for the job\'s name in the platform-api log, and restart the platform-api pods to clear the waiting run.',
  }, `leased-run-given-up:${job}:${new Date().toISOString().slice(0, 13)}`);
});

const app = await buildApp({ config, db });

// Declare the timer holder up front so the shutdown handler can
// reference it safely. SIGTERM that arrives before app.listen()
// completes (e.g. readiness probe failure during onReady) used to
// hit a TDZ on `expiryCheckTimer` and exit the container with
// ReferenceError, masking the real Fastify boot timeout in the logs.
let expiryCheckTimer: NodeJS.Timeout | null = null;
let autoUpgradeTimer: NodeJS.Timeout | null = null;
let acmeWebhook: { close(): Promise<void> } | null = null;

const shutdown = async () => {
  if (expiryCheckTimer) clearInterval(expiryCheckTimer);
  if (autoUpgradeTimer) clearInterval(autoUpgradeTimer);
  if (acmeWebhook) await acmeWebhook.close().catch(() => {});
  await app.close();
  // Hand scheduled jobs to the remaining replicas now, not after their ttl
  // (a job still running here keeps its lease until it expires).
  await releaseAllSchedulerLeases(db).catch(() => 0);
  await closeDb();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/**
 * Never let a stray promise rejection terminate the management API.
 *
 * Node 15+ treats an unhandled rejection as fatal. For a management API whose
 * entire job is to remain reachable while the infrastructure underneath it is
 * failing, that default is backwards: the process dies exactly when operators
 * need it.
 *
 * Measured on staging. Killing the node holding the Postgres primary
 * produced ~3 minutes of 502 — and every outage surface the platform has (the
 * node-down banner, affected-tenants modal, recovery wizard) is served BY this
 * API, so the operator was blind for precisely the first three minutes of the
 * incident. The container exit was:
 *
 *     exitCode=1 reason=Error
 *     TypeError: Cannot read properties of undefined (reading 'Symbol(pino.msgPrefix)')
 *
 * The database errors themselves were caught and logged correctly. What killed
 * the process was an ERROR PATH that threw — a scheduler's catch block calling
 * a logger method that had lost its receiver — inside an `async` setInterval
 * callback, where a throw becomes an unhandled rejection with nowhere to go.
 *
 * `safe-tick.ts` already argues this case per-call-site ("a scheduler tick must
 * never terminate the API"). This makes it true universally, including for the
 * error paths that safeTick itself cannot guard.
 *
 * NOT a licence to ignore these: every line logged here is a bug worth fixing,
 * and the log is deliberately loud so they surface. It is the difference
 * between a logged defect and an outage.
 *
 * `uncaughtException` stays fatal. A synchronous throw that escaped every frame
 * can leave module state inconsistent, and a restart is the honest response —
 * but it is logged first, because the crash was diagnosable only
 * from `kubectl logs --previous`.
 */
process.on('unhandledRejection', (reason: unknown) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  // eslint-disable-next-line no-console
  console.error(
    '[fatal-guard] unhandled promise rejection (continuing — the API must not die '
    + 'with its dependencies; THIS IS A BUG, fix the rejecting path):',
    err.stack ?? err.message,
  );
});

process.on('uncaughtException', (err: Error) => {
  // eslint-disable-next-line no-console
  console.error('[fatal-guard] uncaught exception (exiting):', err.stack ?? err.message);
  process.exit(1);
});

await app.listen({ port: config.PORT, host: '0.0.0.0' });
console.log(`Server listening on port ${config.PORT}`);

// After a failover or restore, close the pooled connections still open to the
// replaced database server: without it a query on one hangs for ~15 minutes
// (db/stale-server-guard.ts). DB_STALE_SERVER_GUARD=off turns it off.
startDbServerWatch();

// Warm the DNS-resolver settings cache so mail deliverability's SYNC accessor
// (which has no db handle) sees the operator's choice on the first probe
// rather than one TTL later. Non-fatal: a cold cache degrades to the previous
// per-module defaults.
void primeDnsResolverCache(app.db);

// One k8s client set shared by the post-listen startup passes below (built
// once rather than per-IIFE). null when no kubeconfig is available (e.g. a
// unit-test boot) — every consumer treats that as "skip the cluster bits".
const startupK8s = (() => {
  try { return createK8sClients(config.KUBECONFIG_PATH); } catch { return null; }
})();

// SYSTEM tenant self-healing pass (ADR-040). Runs on every startup
// (~10 ms when the row already exists) so a Postgres restore from a
// pre-SYSTEM backup, or accidental direct-SQL deletion, gets caught
// before any operator action. seed.ts must have created hosting_plans
// + regions first; if missing, log and continue — the platform can
// still serve requests, just without an indelible SYSTEM row.
(async () => {
  try {
    const result = await bootstrapSystemTenant(db, {
      k8s: startupK8s,
      log: {
        info: (msg) => app.log.info(msg),
        warn: (msg, err) => app.log.warn({ err }, msg),
      },
    });
    if (result.created) {
      app.log.info(`[system-tenant] bootstrap created SYSTEM tenant ${result.tenantId}`);
    }
  } catch (err) {
    app.log.warn({ err }, '[system-tenant] startup bootstrap failed (continuing)');
  }
})();

// Version spine (ADR-045): record the running pod's version as the durable
// `installed_platform_version` so upgrade pre-flight/gating reads a value that
// survives pod restarts. No-op until PLATFORM_VERSION is wired; non-fatal.
(async () => {
  try {
    const v = await persistInstalledVersion(db);
    if (v) app.log.info(`[version-spine] installed_platform_version = ${v}`);
  } catch (err) {
    app.log.warn({ err }, '[version-spine] failed to persist installed version (continuing)');
  }
})();

// Release source (R49): make the hosts' ConfigMap say what the saved setting
// says, adopting a bootstrap-written value when nothing is saved yet. Post-listen
// and non-fatal like the passes above; a save from the admin panel retries it.
void reconcileReleaseSourceAtStartup(app);

// Platform-migration registry (W9 / ADR-045). Runs the pending TypeScript
// cluster-migrations (DaemonSets, baselines, reconciler enablement) exactly
// like the system-tenant + version-spine convergence passes above: AFTER
// listen, non-blocking. These are eventual-convergence steps, NOT serving
// prerequisites (the SQL *schema* migrations — which ARE prerequisites — run in
// the entrypoint before this process). Running post-listen means a slow/hung
// migration can never block boot or crashloop the pod. An HA peer holding the
// advisory lock skips. PLATFORM_SKIP_MIGRATIONS=1 is the escape hatch.
(async () => {
  try {
    const { runStartupMigrations } = await import('./modules/platform-upgrades/index.js');
    const result = await runStartupMigrations({
      db,
      pool: getPool(),
      k8s: startupK8s,
      config: { PLATFORM_VERSION: config.PLATFORM_VERSION, KUBECONFIG_PATH: config.KUBECONFIG_PATH },
      log: {
        info: (msg) => app.log.info(msg),
        warn: (msg, err) => app.log.warn({ err }, msg),
      },
      skip: process.env.PLATFORM_SKIP_MIGRATIONS === '1',
    });
    if (result.ran && result.failed) {
      // The runner HALTED the sequence (no later migration ran on a broken
      // base). The API keeps serving — convergence is idempotent + retried on
      // the next boot. Surfaced loud for the operator.
      app.log.error('[platform-migrations] a migration FAILED — sequence halted; API continues serving (idempotent retry next boot). See preceding warnings.');
    } else if (result.ran && result.applied > 0) {
      app.log.info(`[platform-migrations] applied ${result.applied} migration(s)`);
    }
  } catch (err) {
    // The runner never throws for a migration failure; this guards an infra
    // error (pool/DB). Non-fatal — the API serves regardless.
    app.log.warn({ err }, '[platform-migrations] runner errored (continuing)');
  }
})();

// ACME DNS-01 solver webhook (ADR-058). Serves the aggregated API that
// cert-manager calls to publish challenge TXT records through the
// platform's own DNS provider groups — the path that makes wildcard
// certificates possible without copying DNS credentials into the
// cert-manager namespace. No-op unless its serving cert is mounted.
(async () => {
  try {
    const { startAcmeDns01WebhookIfConfigured } = await import('./modules/acme-dns01/index.js');
    acmeWebhook = await startAcmeDns01WebhookIfConfigured({
      db,
      k8s: startupK8s,
      encryptionKey: process.env.PLATFORM_ENCRYPTION_KEY ?? '0'.repeat(64),
      logger: {
        info: (obj, msg) => app.log.info(obj as object, msg),
        warn: (obj, msg) => app.log.warn(obj as object, msg),
        error: (obj, msg) => app.log.error(obj as object, msg),
      },
    });
  } catch (err) {
    // Never fatal: the management API must keep serving even if the
    // solver cannot start. Wildcard orders will stall and the cert
    // reconciler reports that to the operator.
    app.log.error({ err }, '[acme-dns01] solver webhook failed to start (continuing)');
  }
})();

// Check for expired subscriptions every hour
const EXPIRY_CHECK_INTERVAL = 60 * 60 * 1000;
// One replica suspends: replicas that read the same expired tenant each ran
// the suspend cascade (hooks, notices) for it.
const suspendExpired = async (): Promise<number> => {
  // The run lock keeps the hourly check off one an admin has started.
  const leased = await withSchedulerLease(db, 'subscription-expiry', EXPIRY_CHECK_INTERVAL * 1.5,
    () => runExclusive(db, 'subscription-expiry', () => suspendExpiredTenants(db)));
  return leased.ran && leased.value.ran ? leased.value.value : 0;
};
expiryCheckTimer = setInterval(async () => {
  try {
    const count = await suspendExpired();
    if (count > 0) {
      app.log.info(`Auto-suspended ${count} tenant(s) with expired subscriptions`);
    }
  } catch (err) {
    app.log.error({ err }, 'Failed to check expired subscriptions');
  }
}, EXPIRY_CHECK_INTERVAL);

// Run immediately on startup
suspendExpired().catch((err) => {
  app.log.error({ err }, 'Failed initial expired subscription check');
});

// Auto-upgrade cron — runs every 24h. Opt-in per deployment via
// deployments.autoUpgrade=true. Strict apps are always skipped (handled
// inside runAutoUpgradePass + at the setAutoUpgrade API). The k8s tenant
// is lazily created; if no kubeconfig is available (e.g. unit-test boot),
// the cron is a no-op.
const AUTO_UPGRADE_INTERVAL = 24 * 60 * 60 * 1000;
const getAutoUpgradeK8s = () => {
  try {
    return createK8sClients(config.KUBECONFIG_PATH);
  } catch {
    return null;
  }
};
autoUpgradeTimer = setInterval(async () => {
  try {
    // One replica upgrades: two passes would upgrade the same deployment at once.
    const leased = await withSchedulerLease(db, 'deployment-auto-upgrade', AUTO_UPGRADE_INTERVAL * 1.5,
      () => runAutoUpgradePass(db, getAutoUpgradeK8s()));
    if (!leased.ran) return;
    const result = leased.value;
    if (result.upgraded > 0 || result.failed > 0) {
      app.log.info(
        `[auto-upgrade] attempted=${result.attempted} upgraded=${result.upgraded} skipped=${result.skipped} failed=${result.failed}`,
      );
    }
    if (result.failures.length > 0) {
      for (const f of result.failures) {
        app.log.warn(`[auto-upgrade] deployment ${f.deploymentId}: ${f.error}`);
      }
    }
  } catch (err) {
    app.log.error({ err }, 'Auto-upgrade cron pass failed');
  }
}, AUTO_UPGRADE_INTERVAL);
