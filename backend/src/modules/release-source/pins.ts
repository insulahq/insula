/**
 * R49 P2 — what a signed release manifest pins beyond its version: the git
 * commit its tag names, and the SHA-256 of each file the release publishes.
 *
 * The signature only says the manifest is genuine. The asset hashes extend that
 * to every file a mirror hands out next to it: a binary of another release served
 * under this tag, or a join script edited on the mirror, is refused. The commit is
 * recorded and shape-checked, but nothing enforces it yet: the cluster's Flux
 * source still follows the tag (see docs/roadmap/CONFIGURABLE_RELEASE_SOURCE.md).
 *
 * Both fields are optional while older releases are still installed: a release
 * that names nothing is used as before. A field that is present but malformed is
 * refused outright, since the signed manifest is then not what release.yml wrote.
 * A release that names some files names all it publishes, so a file missing from
 * a non-empty `assets` is refused too ('missing'), never waved through.
 */

/** A git object id: SHA-1 today, SHA-256 for a repository converted to it. */
export const GIT_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_ASSETS = 64;

/** The join script every release publishes beside its binaries. */
export const JOIN_SCRIPT_ASSET = 'join-node.sh';

export interface ReleasePins {
  /** The commit the release tag names; null when the release does not say. */
  readonly commit: string | null;
  /** File name → lowercase hex SHA-256. Empty when the release names none. */
  readonly assets: Readonly<Record<string, string>>;
}

export type ReleasePinsResult =
  | { readonly ok: true; readonly pins: ReleasePins }
  | { readonly ok: false; readonly reason: string };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function readAssets(raw: unknown): Record<string, string> | string {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) return 'assets is not an object';
  const entries = Object.entries(raw);
  if (entries.length > MAX_ASSETS) return `assets names more than ${MAX_ASSETS} files`;
  const assets: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!ASSET_NAME_RE.test(name)) return `assets has an invalid file name ${JSON.stringify(name.slice(0, 100))}`;
    const sha = isPlainObject(value) ? value['sha256'] : undefined;
    if (typeof sha !== 'string' || !SHA256_RE.test(sha)) return `assets.${name}.sha256 is not a SHA-256`;
    assets[name] = sha;
  }
  return assets;
}

/** Read the pins of an already signature-verified manifest. */
export function releasePinsFrom(manifest: { readonly commit?: unknown; readonly assets?: unknown }): ReleasePinsResult {
  const rawCommit = manifest.commit;
  if (rawCommit !== undefined && (typeof rawCommit !== 'string' || !GIT_COMMIT_RE.test(rawCommit))) {
    return { ok: false, reason: 'commit is not a git commit id' };
  }
  const assets = readAssets(manifest.assets);
  if (typeof assets === 'string') return { ok: false, reason: assets };
  return { ok: true, pins: { commit: typeof rawCommit === 'string' ? rawCommit : null, assets } };
}

/**
 * - `match`: the file the release names.
 * - `mismatch`: another file under that name. Refuse.
 * - `missing`: the release names files, but not this one. Refuse: it is not part
 *   of the release.
 * - `unpinned`: the release names no files at all (from before R49 P2); only the
 *   signature vouches for it.
 */
export type AssetCheck = 'match' | 'mismatch' | 'missing' | 'unpinned';

/** Whether `sha256` (lowercase hex) is the file the release names as `name`. */
export function checkPinnedAsset(pins: ReleasePins, name: string, sha256: string): AssetCheck {
  if (Object.keys(pins.assets).length === 0) return 'unpinned';
  const want = pins.assets[name];
  if (want === undefined) return 'missing';
  return want === sha256 ? 'match' : 'mismatch';
}
