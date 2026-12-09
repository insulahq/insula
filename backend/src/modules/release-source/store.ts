/**
 * API side of the release source: the saved setting, and the
 * `platform-release-source` ConfigMap the hosts read it from.
 *
 * The setting (platform_settings) is the source of truth. The ConfigMap is a
 * projection for the hosts — `insula self-upgrade` reads it with the same
 * kubeconfig it reads `platform-version` with, so no environment variable on
 * the systemd unit is needed. It is written on every save and at API start,
 * which also repairs a ConfigMap that was edited or deleted by hand.
 *
 * Only a SAVED source is projected. With nothing saved there is no ConfigMap,
 * so each host keeps its own fallback (PLATFORM_OPS_REPO, PLATFORM_RELEASES_REPO,
 * else the default): writing the API's default there would override a fork
 * that points its hosts elsewhere through their environment.
 *
 * Bootstrap writes the ConfigMap (origin `bootstrap`) before the API exists;
 * when nothing is saved yet, the API adopts that value into the setting once.
 */

import { eq } from 'drizzle-orm';
import type * as k8s from '@kubernetes/client-node';
import type { ReleaseSource, ReleaseSourceState } from '@insula/api-contracts';
import { platformSettings } from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import {
  RELEASE_SOURCE_CONFIGMAP,
  RELEASE_SOURCE_NAMESPACE,
  RELEASE_SOURCE_ORIGIN_ANNOTATION,
  RELEASE_SOURCE_SETTING_KEY,
  releaseSourceFromConfigMapData,
  releaseSourceToConfigMapData,
  resolveReleaseSource,
} from './resolve.js';

/** The 5-minute "latest version" cache in platform-updates/service.ts keys off this. */
const LATEST_CHECKED_AT_KEY = 'latest_version_checked_at';

async function getSetting(db: Database, key: string): Promise<string | null> {
  const [row] = await db.select().from(platformSettings).where(eq(platformSettings.key, key));
  return row?.value ?? null;
}

async function setSetting(db: Database, key: string, value: string): Promise<void> {
  await db.insert(platformSettings).values({ key, value })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value } });
}

export async function loadReleaseSourceState(db: Database, env: NodeJS.ProcessEnv = process.env): Promise<ReleaseSourceState> {
  return resolveReleaseSource(await getSetting(db, RELEASE_SOURCE_SETTING_KEY), env);
}

/** Save the setting, and expire the cached "latest version" so it is read from the new source. */
export async function saveReleaseSource(db: Database, source: ReleaseSource): Promise<void> {
  await setSetting(db, RELEASE_SOURCE_SETTING_KEY, JSON.stringify(source));
  await setSetting(db, LATEST_CHECKED_AT_KEY, new Date(0).toISOString());
}

// ─── ConfigMap ───────────────────────────────────────────────────────

export interface ReleaseSourceConfigMap {
  readonly data: Readonly<Record<string, string>>;
  readonly annotations: Readonly<Record<string, string>>;
}

/** The operations the reconciler needs; a seam for tests. */
export interface ReleaseSourceConfigMapApi {
  /** Null when the ConfigMap does not exist. */
  read(): Promise<ReleaseSourceConfigMap | null>;
  /** Create, or replace whole. */
  write(data: Record<string, string>): Promise<void>;
  /** Delete it; a missing ConfigMap is not an error. */
  remove(): Promise<void>;
}

function statusCodeOf(err: unknown): number | undefined {
  const e = err as { statusCode?: number; code?: number } | null;
  return e?.statusCode ?? e?.code;
}

export function k8sReleaseSourceConfigMapApi(core: k8s.CoreV1Api): ReleaseSourceConfigMapApi {
  const body = (data: Record<string, string>) => ({
    metadata: {
      name: RELEASE_SOURCE_CONFIGMAP,
      namespace: RELEASE_SOURCE_NAMESPACE,
      labels: {
        'app.kubernetes.io/part-of': 'hosting-platform',
        'app.kubernetes.io/managed-by': 'platform-api',
      },
      annotations: { [RELEASE_SOURCE_ORIGIN_ANNOTATION]: 'api' },
    },
    data,
  });
  return {
    async read() {
      try {
        const cm = (await core.readNamespacedConfigMap({
          name: RELEASE_SOURCE_CONFIGMAP,
          namespace: RELEASE_SOURCE_NAMESPACE,
        } as unknown as Parameters<typeof core.readNamespacedConfigMap>[0])) as {
          data?: Record<string, string>;
          metadata?: { annotations?: Record<string, string> };
        };
        return { data: cm.data ?? {}, annotations: cm.metadata?.annotations ?? {} };
      } catch (err) {
        if (statusCodeOf(err) === 404) return null;
        throw err;
      }
    },
    async write(data) {
      try {
        await core.replaceNamespacedConfigMap({
          name: RELEASE_SOURCE_CONFIGMAP,
          namespace: RELEASE_SOURCE_NAMESPACE,
          body: body(data),
        } as unknown as Parameters<typeof core.replaceNamespacedConfigMap>[0]);
      } catch (err) {
        if (statusCodeOf(err) !== 404) throw err;
        await core.createNamespacedConfigMap({
          namespace: RELEASE_SOURCE_NAMESPACE,
          body: body(data),
        } as unknown as Parameters<typeof core.createNamespacedConfigMap>[0]);
      }
    },
    async remove() {
      try {
        await core.deleteNamespacedConfigMap({
          name: RELEASE_SOURCE_CONFIGMAP,
          namespace: RELEASE_SOURCE_NAMESPACE,
        } as unknown as Parameters<typeof core.deleteNamespacedConfigMap>[0]);
      } catch (err) {
        if (statusCodeOf(err) !== 404) throw err;
      }
    },
  };
}

function sameData(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

export type ReconcileOutcome = 'adopted' | 'written' | 'removed' | 'unchanged';

export interface ReconcileResult {
  readonly outcome: ReconcileOutcome;
  readonly state: ReleaseSourceState;
  /** A bootstrap-written ConfigMap that could not be read as a source (removed). */
  readonly ignoredBootstrapValue: boolean;
}

/**
 * Make the ConfigMap follow the setting: a saved source is written there; with
 * nothing saved, a bootstrap-written value becomes the setting first, and
 * otherwise the ConfigMap is removed so the hosts use their own fallback.
 */
export async function reconcileReleaseSourceConfigMap(
  db: Database,
  cm: ReleaseSourceConfigMapApi,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReconcileResult> {
  const saved = await getSetting(db, RELEASE_SOURCE_SETTING_KEY);
  const state = resolveReleaseSource(saved, env);
  const existing = await cm.read();
  const origin = existing?.annotations[RELEASE_SOURCE_ORIGIN_ANNOTATION];

  if (state.origin === 'setting') {
    const desired = releaseSourceToConfigMapData(state.source);
    if (existing && origin === 'api' && sameData(existing.data, desired)) {
      return { outcome: 'unchanged', state, ignoredBootstrapValue: false };
    }
    await cm.write(desired);
    return { outcome: 'written', state, ignoredBootstrapValue: false };
  }

  const nothingSaved = saved === null || saved.trim() === '';
  if (nothingSaved && existing && origin === 'bootstrap') {
    const fromBootstrap = releaseSourceFromConfigMapData(existing.data);
    if (fromBootstrap) {
      await saveReleaseSource(db, fromBootstrap);
      await cm.write(releaseSourceToConfigMapData(fromBootstrap));
      return { outcome: 'adopted', state: { source: fromBootstrap, origin: 'setting', savedValueInvalid: false }, ignoredBootstrapValue: false };
    }
    await cm.remove();
    return { outcome: 'removed', state, ignoredBootstrapValue: true };
  }

  if (!existing) return { outcome: 'unchanged', state, ignoredBootstrapValue: false };
  await cm.remove();
  return { outcome: 'removed', state, ignoredBootstrapValue: false };
}
