/**
 * Alarm for the component that restarts programs after a settings change.
 *
 * Stakater Reloader (k8s/base/reloader) rolls a workload when a ConfigMap or
 * Secret it names changes (ADR-066). It only reacts to changes it sees: one
 * made while it is down is never caught up, and nothing else reports that the
 * pods still run the old settings. So its absence has to be told.
 *
 * Every tick reads its Deployment. Down for DOWN_GRACE_MS → one alert; ready
 * again after an alert → one "recovered", which says what to check. A read
 * that fails says nothing about Reloader and changes nothing. A notice whose
 * dispatch failed is sent again on the next tick.
 */
import { eq } from 'drizzle-orm';
import type * as k8s from '@kubernetes/client-node';
import type { Logger } from 'pino';
import type { Database } from '../../db/index.js';
import { platformSettings } from '../../db/schema.js';
import { withSchedulerLease } from '../../shared/scheduler-lease.js';
import { notifyAdminOperationalEvent, type NoticeOutcome } from '../notifications/events.js';

export const RELOADER_NAMESPACE = 'kube-system';
export const RELOADER_DEPLOYMENT = 'reloader-reloader';
export const RELOADER_OUTAGE_KEY = 'config_reload_outage';
export const RELOADER_TICK_MS = 5 * 60_000;
/** A drained node or an update replaces the pod well within this. */
export const DOWN_GRACE_MS = 15 * 60_000;

export type ReloaderState = 'up' | 'down' | 'missing' | 'unknown';

export interface ReloaderOutage {
  /** When it was first seen down (ISO-8601); names the outage in the dedupe keys. */
  readonly downSince: string;
  /** When the alert went out, or null while still within the grace time. */
  readonly alertedAt: string | null;
}

export interface ReloaderTickPorts {
  readonly readState: () => Promise<ReloaderState>;
  readonly readOutage: () => Promise<ReloaderOutage | null>;
  readonly writeOutage: (outage: ReloaderOutage) => Promise<void>;
  readonly clearOutage: () => Promise<void>;
  readonly notifyDown: (state: 'down' | 'missing', outage: ReloaderOutage) => Promise<NoticeOutcome>;
  readonly notifyRecovered: (outage: ReloaderOutage) => Promise<NoticeOutcome>;
  readonly now: () => Date;
}

export async function runReloaderTick(ports: ReloaderTickPorts): Promise<void> {
  const state = await ports.readState();
  if (state === 'unknown') return;
  const outage = await ports.readOutage();

  if (state === 'up') {
    if (!outage) return;
    if (outage.alertedAt && await ports.notifyRecovered(outage) === 'failed') return;
    await ports.clearOutage();
    return;
  }

  const now = ports.now();
  if (!outage) {
    await ports.writeOutage({ downSince: now.toISOString(), alertedAt: null });
    return;
  }
  if (outage.alertedAt || now.getTime() - Date.parse(outage.downSince) < DOWN_GRACE_MS) return;
  if (await ports.notifyDown(state, outage) === 'failed') return;
  await ports.writeOutage({ ...outage, alertedAt: now.toISOString() });
}

export async function readReloaderState(
  apps: Pick<k8s.AppsV1Api, 'readNamespacedDeployment'>,
  log: Pick<Logger, 'warn'>,
): Promise<ReloaderState> {
  try {
    const dep = await apps.readNamespacedDeployment({ namespace: RELOADER_NAMESPACE, name: RELOADER_DEPLOYMENT });
    return (dep.status?.readyReplicas ?? 0) > 0 ? 'up' : 'down';
  } catch (err) {
    const e = err as { code?: unknown; statusCode?: unknown };
    if (e.code === 404 || e.statusCode === 404) return 'missing';
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'config-reload-health: Reloader could not be read');
    return 'unknown';
  }
}

/** A stored row, or null when it is not one this module wrote. */
export function parseOutage(value: string | null | undefined): ReloaderOutage | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<ReloaderOutage> | null;
    if (typeof parsed?.downSince !== 'string' || Number.isNaN(Date.parse(parsed.downSince))) return null;
    return {
      downSince: parsed.downSince,
      alertedAt: typeof parsed.alertedAt === 'string' ? parsed.alertedAt : null,
    };
  } catch {
    return null;
  }
}

/** Date, hour and minute in UTC, as the notification templates write times. */
const readable = (iso: string): string => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

/** Real ports over the database and the cluster. */
export function reloaderPorts(
  db: Database,
  apps: Pick<k8s.AppsV1Api, 'readNamespacedDeployment'>,
  log: Pick<Logger, 'warn'>,
): ReloaderTickPorts {
  return {
    readState: () => readReloaderState(apps, log),
    readOutage: async () => {
      const [row] = await db.select().from(platformSettings)
        .where(eq(platformSettings.key, RELOADER_OUTAGE_KEY)).limit(1);
      return parseOutage(row?.value);
    },
    writeOutage: async (outage) => {
      const value = JSON.stringify(outage);
      await db.insert(platformSettings).values({ key: RELOADER_OUTAGE_KEY, value })
        .onConflictDoUpdate({ target: platformSettings.key, set: { value } });
    },
    clearOutage: async () => {
      await db.delete(platformSettings).where(eq(platformSettings.key, RELOADER_OUTAGE_KEY));
    },
    notifyDown: (state, outage) => notifyAdminOperationalEvent(db, 'platform', {
      subsystem: 'Settings reload',
      objectLabel: 'Reloader',
      detail: `Reloader, which restarts programs after their settings change, ${state === 'missing' ? 'has been missing' : 'has not been running'} since ${readable(outage.downSince)}. Until it is back, programs such as the mail server and the webmail keep their old settings, passwords and certificates.`,
      severityLabel: 'warning',
      recommendedAction: `Check the Deployment ${RELOADER_DEPLOYMENT} in the namespace ${RELOADER_NAMESPACE}.`,
    }, `config-reload:down:${outage.downSince}`),
    notifyRecovered: (outage) => notifyAdminOperationalEvent(db, 'platform', {
      subsystem: 'Settings reload',
      objectLabel: 'Reloader',
      detail: `Reloader runs again; it had been down since ${readable(outage.downSince)}. It does not catch up on settings changed in that time.`,
      severityLabel: 'recovered',
      recommendedAction: 'If you changed settings, passwords or certificates in that time, delete the pods that use them so they start with the new ones.',
    }, `config-reload:recovered:${outage.downSince}`),
    now: () => new Date(),
  };
}

export function startConfigReloadHealthScheduler(deps: {
  readonly db: Database;
  readonly apps: k8s.AppsV1Api;
  readonly log: Pick<Logger, 'info' | 'warn' | 'error'>;
}): () => void {
  const ports = reloaderPorts(deps.db, deps.apps, deps.log);
  const tick = (): void => {
    void withSchedulerLease(deps.db, 'config-reload-health', RELOADER_TICK_MS * 1.5,
      () => runReloaderTick(ports), { log: deps.log }).catch((err) => {
      deps.log.error({ err: err instanceof Error ? err.message : String(err) }, 'config-reload-health: tick failed');
    });
  };
  tick();
  const timer = setInterval(tick, RELOADER_TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
