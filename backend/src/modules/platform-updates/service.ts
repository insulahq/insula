import { eq } from 'drizzle-orm';
import type { PlatformVersionResponse } from '@insula/api-contracts';
import { platformSettings } from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import { parseResourceValue } from '../../shared/resource-parser.js';
import { isNewerVersion } from './poller/semver.js';
import type { MaintenanceWindow } from '@insula/api-contracts';
import {
  AUTO_UPDATE_STATUS_KEY, MAINTENANCE_WINDOW_KEY, parseStatus, parseWindow,
} from '../platform-upgrades/auto-update.js';
import { releaseTagFor } from '../../cli/platform-ops/self-upgrade/release-tag.js';
import type { ReleaseSource } from '@insula/api-contracts';
import { DEFAULT_RELEASE_SOURCE } from '@insula/api-contracts';
import { createReleaseSourceClient, type LatestSource } from '../release-source/client.js';
import { loadReleaseSourceState } from '../release-source/store.js';

/**
 * The latest-version and release-notes reads go to the configured release
 * source (R49): GitHub by default, or an http mirror. No auth is needed for a
 * public GitHub repo; the client adds GITHUB_TOKEN for GitHub hosts only.
 */
function clientFor(source: ReleaseSource) {
  return createReleaseSourceClient(source, {
    githubToken: process.env.GITHUB_TOKEN,
    userAgent: 'insula-platform-api',
  });
}

// PLATFORM_VERSION is injected into the Deployment from the platform-
// version ConfigMap. Before that landed the default was a stale '0.1.0'
// which made the UI always show that regardless of reality; 'unknown'
// is now an explicit sentinel so the UI can distinguish "no version
// wired up" from "really running 0.1.0".
// .trim() because the value is injected from the platform-version ConfigMap
// and Kubernetes ConfigMap values commonly carry a trailing newline.
const CURRENT_VERSION = (process.env.PLATFORM_VERSION?.replace(/^v/, '') ?? 'unknown').trim();
const ENVIRONMENT = process.env.PLATFORM_ENV ?? 'production';

// A "real" platform version is valid SemVer MAJOR.MINOR.PATCH with NO
// leading-zero segments — CalVer `2026.6.1` qualifies (ADR-045 Decision 6),
// `2026.06.1` does not — optionally with a `-<sha>` development suffix. Fully
// anchored so a corrupted env (whitespace, four-part, leading-zero month) is
// rejected before it can pollute the durable installed_platform_version.
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.]+)?$/;

async function getSetting(db: Database, key: string): Promise<string | null> {
  const [row] = await db.select().from(platformSettings).where(eq(platformSettings.key, key));
  return row?.value ?? null;
}

async function setSetting(db: Database, key: string, value: string): Promise<void> {
  await db.insert(platformSettings).values({ key, value }).onConflictDoUpdate({ target: platformSettings.key, set: { value } });
}

/**
 * Record the running pod's version as the durable "installed" version.
 *
 * The version spine (ADR-045) makes `platform_settings.installed_platform_version`
 * the source of truth for "what release is this cluster on" — read by upgrade
 * pre-flight/gating independently of which image is currently up. The running
 * pod (its PLATFORM_VERSION env, injected from the `platform-version` ConfigMap)
 * is authoritative, so every startup persists it. No-op until the version is
 * actually wired (`unknown`), so a misconfigured deploy never writes garbage.
 *
 * @returns the persisted version, or null if the running version isn't wired.
 */
export async function persistInstalledVersion(db: Database): Promise<string | null> {
  if (!VERSION_RE.test(CURRENT_VERSION)) return null;
  await setSetting(db, 'installed_platform_version', CURRENT_VERSION);
  return CURRENT_VERSION;
}

/**
 * Release notes for one version, proxied from the configured release source
 * (the GitHub Releases API, or `<tag>/RELEASE_NOTES.md` on an http mirror).
 *
 * Proxied rather than fetched by the browser: the admin panel is served inside
 * the cluster and an operator's browser may have no route to the source, while
 * this process already reaches it to discover versions at all. It also keeps
 * the outbound call on one auditable path.
 *
 * Never throws for an absent or unreachable release — the caller is rendering a
 * modal next to an "approve" button, and a red panel there would read as "the
 * upgrade is broken". `source` carries the distinction instead: `none` means the
 * tag has no release body (a development build, or notes were never written),
 * `unreachable` means we could not ask.
 *
 * `source` is the configured release source (the route resolves it); the
 * default keeps callers that predate R49 on GitHub.
 */
export async function getReleaseNotes(version: string, source: ReleaseSource = DEFAULT_RELEASE_SOURCE): Promise<{
  version: string;
  notes: string | null;
  source: 'release' | 'none' | 'unreachable';
  url: string | null;
}> {
  const tag = version.replace(/^v/, '');
  if (!VERSION_RE.test(tag)) {
    // Defence in depth: the route validates, but a future caller might not.
    return { version: tag, notes: null, source: 'none', url: null };
  }
  // 'none' for a development build (`2026.9.24-670a573`) or any tag the source
  // has not published — not an error.
  const r = await clientFor(source).releaseNotes(`v${tag}`);
  return { version: tag, notes: r.notes, source: r.source, url: r.url };
}

async function resolveLatestVersion(source: ReleaseSource): Promise<{ version: string | null; source: LatestSource }> {
  // Releases first (only promoted versions); a GitHub repo that only tags yet
  // falls back to its tags. 'unreachable' is a connectivity problem.
  return clientFor(source).latestStable();
}

export async function getVersionInfo(db: Database): Promise<PlatformVersionResponse> {
  const autoUpdate = (await getSetting(db, 'auto_update')) === 'true';
  const lastCheckedAt = await getSetting(db, 'last_update_check');
  let latestVersion = await getSetting(db, 'latest_version');
  let latestSource: LatestSource = (await getSetting(db, 'latest_source')) as LatestSource | null ?? 'none';

  // Re-check upstream at most every 5 minutes.
  //
  // Gated on its OWN timestamp, not on `last_update_check`. The hourly
  // verified poller bumps `last_update_check` on every path it takes — and
  // never writes `latest_version` — so sharing the key let the poller suppress
  // this refresh indefinitely. `latest_version` sat frozen at an old release
  // while `available_version` moved on, which is exactly what made the update
  // banner say "2026.9.30 available (current: 2026.9.30)".
  //
  // They are deliberately different values: `available` is cosign-VERIFIED,
  // `latest` is the raw upstream newest and may include a release that fails
  // verification. Keeping two timestamps keeps two meanings.
  const latestCheckedAt = await getSetting(db, 'latest_version_checked_at');
  const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
  const lastCheck = latestCheckedAt ? new Date(latestCheckedAt).getTime() : 0;

  if (lastCheck < fiveMinutesAgo) {
    const resolved = await resolveLatestVersion((await loadReleaseSourceState(db)).source);
    // Only overwrite the cache on a definitive result; 'unreachable'
    // preserves the last-known-good value instead of regressing the UI.
    if (resolved.source !== 'unreachable') {
      latestVersion = resolved.version;
      latestSource = resolved.source;
      await setSetting(db, 'latest_source', resolved.source);
      if (resolved.version) await setSetting(db, 'latest_version', resolved.version);
    }
    const now = new Date().toISOString();
    await setSetting(db, 'latest_version_checked_at', now);
    // Still bumped so "last checked" in the UI reflects this read too — the
    // poller is not the only thing that talks to GitHub.
    await setSetting(db, 'last_update_check', now);
  }

  // The cosign-VERIFIED available version (W11 poller) is authoritative for the
  // spine + upgrade gating. Fall back to the lazy, UNVERIFIED latest_version only
  // when nothing has been verified yet — so dev/staging (often unsigned) still
  // show an available version, while production upgrade-gating (W13) consumes the
  // verified value. availableVerifyStatus surfaces WHY there's no verified value
  // (e.g. 'unsigned', 'verify-failed') so the UI can warn instead of silently
  // showing the unverified fallback.
  const verifiedAvailable = await getSetting(db, 'available_version');
  const availableVerifiedAt = await getSetting(db, 'available_verified_at');
  const availableVerifyStatus = await getSetting(db, 'available_verify_status');
  const includePrereleases = (await getSetting(db, 'auto_update_include_prereleases')) === 'true';
  const available = verifiedAvailable && VERSION_RE.test(verifiedAvailable) ? verifiedAvailable : latestVersion;

  // installed — durable DB record of the release the cluster is on. Falls back to
  // the running env until persistInstalledVersion() has run. Re-validate on read
  // so a hand-edited / restored-from-backup platform_settings row can't escape an
  // unvalidated string through the API (the field feeds upgrade gating).
  const rawInstalled = await getSetting(db, 'installed_platform_version');
  const installed = rawInstalled && VERSION_RE.test(rawInstalled) ? rawInstalled : CURRENT_VERSION;

  // "unknown" currentVersion means PLATFORM_VERSION isn't wired up —
  // we can't compare semver, so never claim an update is available.
  const canCompare = VERSION_RE.test(CURRENT_VERSION);
  // Compare `available` against the HIGHER of the running env and the durable
  // installed record. During a roll an OLD platform-api pod may still serve this
  // endpoint (its env is the old version) while a NEW pod has already booted and
  // written installed_platform_version=<new>; without this floor that stale pod
  // keeps reporting updateAvailable=true and the update banner lingers ~1 min
  // after the upgrade. The durable record reflects the newest pod that has started.
  const effectiveCurrent =
    canCompare && VERSION_RE.test(installed) && installed !== CURRENT_VERSION && isNewer(installed, CURRENT_VERSION)
      ? installed
      : CURRENT_VERSION;
  const updateAvailable = canCompare && available !== null && available !== effectiveCurrent && isNewer(available, effectiveCurrent);

  const imageUpdateStrategy = ENVIRONMENT === 'production' ? 'manual' as const : 'auto' as const;
  // Normalise the cleared sentinel: post-flight sets pending_update_version to ''
  // once an upgrade converges, so '' (or whitespace) means "nothing pending".
  const rawPending = await getSetting(db, 'pending_update_version');
  const pendingVersion = rawPending && rawPending.trim() !== '' ? rawPending : null;

  // Version spine (ADR-045): three coordinates the admin UI / upgrade flow read.
  //   installed — durable DB record of the release the cluster is on (computed above)
  //   running   — the live pod's version (ConfigMap → PLATFORM_VERSION env)
  //   available — newest upstream release the poller has seen
  return {
    currentVersion: CURRENT_VERSION,
    latestVersion,
    latestSource,
    updateAvailable,
    environment: ENVIRONMENT,
    autoUpdate,
    imageUpdateStrategy,
    pendingVersion,
    lastCheckedAt: lastCheckedAt ?? null,
    installed,
    running: CURRENT_VERSION,
    available,
    // W11 verified-poller surfaces:
    availableVerifiedAt: availableVerifiedAt ?? null,
    availableVerifyStatus: availableVerifyStatus ?? null,
    includePrereleases,
    // ADR-064 §7: when automatic updates may act, and what they did last.
    maintenanceWindow: parseWindow(await getSetting(db, MAINTENANCE_WINDOW_KEY)),
    autoUpdateStatus: parseStatus(await getSetting(db, AUTO_UPDATE_STATUS_KEY)),
  };
}

/**
 * Prerelease-aware "is `latest` a newer release than `current`": `-rc.2` is newer
 * than `-rc.1`, and a stable release is newer than its own RCs. A DEV build stamp
 * (`2026.10.6-2f64f72`) compares as the release it was built on (releaseTagFor),
 * so a dev cluster is not offered the release it already runs.
 *
 * This used to strip every suffix, which made RC → RC and RC → stable read as
 * "already current": an operator on `-rc.1` was never offered `-rc.2` or the
 * stable, although the upgrade itself (upgrade-planner) handles both.
 */
export function isNewer(latest: string, current: string): boolean {
  return isNewerVersion(releaseTagFor(latest), releaseTagFor(current));
}

export async function updateSettings(
  db: Database,
  autoUpdate: boolean,
  includePrereleases?: boolean,
  /** undefined = unchanged; null = clear the window (automatic updates then never act). */
  maintenanceWindow?: MaintenanceWindow | null,
): Promise<{ autoUpdate: boolean; includePrereleases: boolean; maintenanceWindow: MaintenanceWindow | null }> {
  await setSetting(db, 'auto_update', String(autoUpdate));
  if (includePrereleases !== undefined) {
    await setSetting(db, 'auto_update_include_prereleases', String(includePrereleases));
  }
  if (maintenanceWindow !== undefined) {
    await setSetting(db, MAINTENANCE_WINDOW_KEY, maintenanceWindow ? JSON.stringify(maintenanceWindow) : '');
  }
  const effectivePrereleases = (await getSetting(db, 'auto_update_include_prereleases')) === 'true';
  return {
    autoUpdate,
    includePrereleases: effectivePrereleases,
    maintenanceWindow: parseWindow(await getSetting(db, MAINTENANCE_WINDOW_KEY)),
  };
}

// ─── Capacity Check ─────────────────────────────────────────────────────────


interface CapacityCheckResult {
  readonly totalCpu: number;
  readonly totalMemory: number;
  readonly totalStorage: number;
  readonly allocatedCpu: number;
  readonly allocatedMemory: number;
  readonly allocatedStorage: number;
  readonly requestedCpu: number;
  readonly requestedMemory: number;
  readonly requestedStorage: number;
  readonly fits: boolean;
  readonly warnings: readonly string[];
}

export async function getCapacityCheck(
  db: Database,
  appMinCpu: string,
  appMinMemory: string,
  appMinStorage: string,
): Promise<CapacityCheckResult> {
  // Read total node capacity from platform_settings (defaults for CX32)
  const cpuTotal = parseResourceValue(
    (await getSetting(db, 'node_cpu_total')) ?? '4',
    'cpu',
  );
  const memoryTotal = parseResourceValue(
    (await getSetting(db, 'node_memory_total')) ?? '8Gi',
    'memory',
  );
  const storageTotal = parseResourceValue(
    (await getSetting(db, 'node_storage_total')) ?? '80Gi',
    'storage',
  );

  // Sum allocated resources from running application instances
  // For Phase 1, since we don't have real instances yet, allocated is 0
  const allocatedCpu = 0;
  const allocatedMemory = 0;
  const allocatedStorage = 0;

  const requestedCpu = parseResourceValue(appMinCpu, 'cpu');
  const requestedMemory = parseResourceValue(appMinMemory, 'memory');
  const requestedStorage = parseResourceValue(appMinStorage, 'storage');

  const availableCpu = cpuTotal - allocatedCpu;
  const availableMemory = memoryTotal - allocatedMemory;
  const availableStorage = storageTotal - allocatedStorage;

  const warnings: string[] = [];
  let fits = true;

  if (requestedCpu > availableCpu) {
    fits = false;
    warnings.push(
      `This application requires ${requestedCpu.toFixed(2)} CPU but only ${availableCpu.toFixed(2)} CPU is available`,
    );
  } else if ((allocatedCpu + requestedCpu) / cpuTotal >= 0.95) {
    warnings.push(
      `Installing this application would use ${(((allocatedCpu + requestedCpu) / cpuTotal) * 100).toFixed(0)}% of total CPU`,
    );
  }

  if (requestedMemory > availableMemory) {
    fits = false;
    warnings.push(
      `This application requires ${requestedMemory.toFixed(2)}Gi memory but only ${availableMemory.toFixed(2)}Gi is available`,
    );
  } else if ((allocatedMemory + requestedMemory) / memoryTotal >= 0.95) {
    warnings.push(
      `Installing this application would use ${(((allocatedMemory + requestedMemory) / memoryTotal) * 100).toFixed(0)}% of total memory`,
    );
  }

  if (requestedStorage > availableStorage) {
    fits = false;
    warnings.push(
      `This application requires ${requestedStorage.toFixed(2)}Gi storage but only ${availableStorage.toFixed(2)}Gi is available`,
    );
  } else if ((allocatedStorage + requestedStorage) / storageTotal >= 0.95) {
    warnings.push(
      `Installing this application would use ${(((allocatedStorage + requestedStorage) / storageTotal) * 100).toFixed(0)}% of total storage`,
    );
  }

  return {
    totalCpu: cpuTotal,
    totalMemory: memoryTotal,
    totalStorage: storageTotal,
    allocatedCpu,
    allocatedMemory,
    allocatedStorage,
    requestedCpu,
    requestedMemory,
    requestedStorage,
    fits,
    warnings,
  };
}

// triggerUpdate was removed. It set `pending_update_version` and
// relied on the platform-update-checker CronJob to run `flux reconcile`, which
// does NOT re-pin the tag → a no-op on the production pull model. The real
// upgrade path is the ADR-045 re-pin (POST /admin/platform/upgrade, module
// platform-upgrades), which also sets `pending_update_version` for post-flight.
