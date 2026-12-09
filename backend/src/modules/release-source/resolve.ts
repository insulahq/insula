/**
 * The effective release source, and the ConfigMap form the hosts read it in.
 *
 * Precedence: the saved setting (`platform_settings.release_source`), else the
 * PLATFORM_RELEASES_REPO environment override forks already use, else the
 * built-in default. A saved value that does not parse is ignored and reported
 * (`savedValueInvalid`), never half-used: the fallback is the canonical
 * source, and everything fetched is signature-checked either way.
 *
 * Pure (no DB, no Kubernetes): the host binary bundles it.
 */

import {
  DEFAULT_RELEASE_SOURCE,
  RELEASE_REPO_RE,
  releaseSourceSchema,
  type ReleaseSource,
  type ReleaseSourceState,
} from '@insula/api-contracts';

export const RELEASE_SOURCE_SETTING_KEY = 'release_source';
export const RELEASE_SOURCE_CONFIGMAP = 'platform-release-source';
export const RELEASE_SOURCE_NAMESPACE = 'platform';
/**
 * Who wrote the ConfigMap. Bootstrap writes `bootstrap` before the API exists;
 * the API adopts such a value into the setting once, then owns the ConfigMap
 * (`api`). Without the marker the API could not tell a bootstrap choice from
 * its own earlier write of the default.
 */
export const RELEASE_SOURCE_ORIGIN_ANNOTATION = 'insula.host/release-source-origin';

/** The environment override, when it names a usable GitHub repo. */
export function environmentReleaseSource(env: NodeJS.ProcessEnv, names: readonly string[]): ReleaseSource | null {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return RELEASE_REPO_RE.test(value) ? { driver: 'github', repo: value } : null;
  }
  return null;
}

/** Parse a stored setting value. Null when absent or unusable. */
export function parseSavedReleaseSource(saved: string | null): ReleaseSource | null {
  if (saved === null || saved.trim() === '') return null;
  try {
    const parsed = releaseSourceSchema.safeParse(JSON.parse(saved));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function resolveReleaseSource(saved: string | null, env: NodeJS.ProcessEnv): ReleaseSourceState {
  const fromSetting = parseSavedReleaseSource(saved);
  if (fromSetting) return { source: fromSetting, origin: 'setting', savedValueInvalid: false };
  const savedValueInvalid = saved !== null && saved.trim() !== '';
  const fromEnv = environmentReleaseSource(env, ['PLATFORM_RELEASES_REPO']);
  if (fromEnv) return { source: fromEnv, origin: 'environment', savedValueInvalid };
  return { source: DEFAULT_RELEASE_SOURCE, origin: 'default', savedValueInvalid };
}

export function releaseSourceToConfigMapData(source: ReleaseSource): Record<string, string> {
  return source.driver === 'github'
    ? { driver: 'github', repo: source.repo }
    : { driver: 'http', base: source.base };
}

/** Parse ConfigMap data back into a source. Null when it does not describe one. */
export function releaseSourceFromConfigMapData(data: Readonly<Record<string, string>> | undefined): ReleaseSource | null {
  if (!data) return null;
  const candidate = data.driver === 'github'
    ? { driver: 'github', repo: data.repo ?? '' }
    : data.driver === 'http' ? { driver: 'http', base: data.base ?? '' } : null;
  if (!candidate) return null;
  const parsed = releaseSourceSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function describeReleaseSource(source: ReleaseSource): string {
  return source.driver === 'github' ? `GitHub ${source.repo}` : source.base;
}

/** A ConfigMap read as the host sees it. */
export type HostConfigMapRead =
  | { readonly found: true; readonly data: Readonly<Record<string, string>> }
  | { readonly found: false; readonly status: number | null; readonly error?: string };

/**
 * The source a host downloads from: the cluster's platform-release-source
 * ConfigMap, else the environment (PLATFORM_OPS_REPO, then the poller's
 * PLATFORM_RELEASES_REPO, so a fork sets one name), else the default.
 *
 * A missing ConfigMap is normal on a cluster from before R49 and stays quiet.
 * Anything else — forbidden, unreachable, unparseable — is reported: a silent
 * fallback would hide a mirror that is configured but not reaching this host.
 */
export function hostReleaseSource(
  read: HostConfigMapRead,
  env: NodeJS.ProcessEnv,
  warn: (msg: string) => void,
): ReleaseSource {
  const fallback = environmentReleaseSource(env, ['PLATFORM_OPS_REPO', 'PLATFORM_RELEASES_REPO']) ?? DEFAULT_RELEASE_SOURCE;
  const where = `ConfigMap ${RELEASE_SOURCE_NAMESPACE}/${RELEASE_SOURCE_CONFIGMAP}`;
  if (read.found) {
    const source = releaseSourceFromConfigMapData(read.data);
    if (source) return source;
    warn(`${where} does not describe a valid release source — using ${describeReleaseSource(fallback)}`);
    return fallback;
  }
  if (read.status !== 404) {
    warn(`could not read ${where} (${read.status ?? 'no response'}${read.error ? `: ${read.error}` : ''}) — using ${describeReleaseSource(fallback)}`);
  }
  return fallback;
}
