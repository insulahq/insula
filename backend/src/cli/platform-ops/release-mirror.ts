/**
 * `insula release mirror` (roadmap R49): fill a release-mirror tree that an
 * `http` release source can serve.
 *
 *   <to>/index.json                         { "releases": [{ "tag", "prerelease" }] }
 *   <to>/<tag>/release-manifest.json(.sig)
 *   <to>/<tag>/insula-linux-<arch>(.sig)
 *   <to>/<tag>/join-node.sh                 (when the release names it)
 *   <to>/<tag>/RELEASE_NOTES.md             (when the source has notes)
 *   <to>/<tag>/.complete                    (written last; a tag without it is not listed)
 *
 * Every manifest and binary is checked against the signing key before it is
 * written, and every file the manifest names against the SHA-256 it gives, so a
 * mirror only ever serves what the release pipeline signed. The
 * hosts check again on download: the mirror is a copy, never a trust decision.
 *
 * Each tag is downloaded into a `.partial-*` folder and renamed into place, and
 * index.json is rewritten from what is complete on disk — an interrupted run
 * leaves the previous mirror intact and is resumed by running it again.
 */
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyCosignSignature } from '../../modules/platform-updates/poller/verify.js';
import { compareVersions, isPrerelease, isValidVersion } from '../../modules/platform-updates/poller/semver.js';
import { INDEX_FILE, MANIFEST_ASSET, NOTES_ASSET, RELEASE_TAG_RE, SIGNATURE_ASSET, type ReleaseSourceClient } from '../../modules/release-source/client.js';
import { describeReleaseSource } from '../../modules/release-source/resolve.js';
import { checkPinnedAsset, JOIN_SCRIPT_ASSET, releasePinsFrom, type ReleasePins } from '../../modules/release-source/pins.js';

export const COMPLETE_MARKER = '.complete';
export const LOCK_FILE = '.mirror.lock';
export const MIRROR_ARCHES = ['amd64', 'arm64'] as const;

const MANIFEST_MAX_BYTES = 1024 * 1024;
const SCRIPT_MAX_BYTES = 1024 * 1024;
const SIG_MAX_BYTES = 64 * 1024;
const BINARY_MAX_BYTES = 300 * 1024 * 1024;
const SMALL_TIMEOUT_MS = 30_000;
const BINARY_TIMEOUT_MS = 600_000;

export interface MirrorOptions {
  readonly to: string;
  /** How many of the newest releases to keep in the mirror. */
  readonly keep: number;
  readonly prereleases: boolean;
  /** Remove mirrored releases that are no longer among the newest `keep`. */
  readonly prune: boolean;
  readonly publicKeyPem: string;
}

export interface MirrorIo {
  readonly client: ReleaseSourceClient;
  readonly log: (line: string) => void;
}

export interface MirrorResult {
  readonly mirrored: readonly string[];
  readonly alreadyPresent: readonly string[];
  readonly failed: ReadonlyArray<{ readonly tag: string; readonly reason: string }>;
  readonly pruned: readonly string[];
  /** Releases index.json lists after the run. */
  readonly indexed: number;
}

export class MirrorError extends Error {}

const versionOf = (tag: string): string => tag.replace(/^v/, '');

/** The newest `keep` releases the run should hold, newest first. */
export function releasesToMirror(
  releases: ReadonlyArray<{ readonly tagName: string; readonly draft: boolean; readonly prerelease: boolean }>,
  keep: number,
  prereleases: boolean,
): string[] {
  const tags = releases
    .filter((r) => !r.draft && RELEASE_TAG_RE.test(r.tagName) && isValidVersion(versionOf(r.tagName)))
    .filter((r) => prereleases || !(r.prerelease || isPrerelease(versionOf(r.tagName))))
    .map((r) => r.tagName);
  return [...new Set(tags)].sort((a, b) => compareVersions(versionOf(b), versionOf(a))).slice(0, keep);
}

/** Tags that are complete on disk, newest first. */
export function completeTags(to: string): string[] {
  if (!existsSync(to)) return [];
  return readdirSync(to, { withFileTypes: true })
    .filter((d) => d.isDirectory() && RELEASE_TAG_RE.test(d.name) && existsSync(join(to, d.name, COMPLETE_MARKER)))
    .map((d) => d.name)
    .sort((a, b) => compareVersions(versionOf(b), versionOf(a)));
}

function writeIndex(to: string): number {
  const tags = completeTags(to);
  const index = { releases: tags.map((tag) => ({ tag, prerelease: isPrerelease(versionOf(tag)) })) };
  const tmp = join(to, `.${INDEX_FILE}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`);
  renameSync(tmp, join(to, INDEX_FILE));
  return tags.length;
}

async function download(io: MirrorIo, tag: string, name: string, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  let reason = 'not found';
  const body = await io.client.fetchAsset(io.client.assetUrl(tag, name), { maxBytes, timeoutMs }, (r) => { reason = r; });
  if (!body) throw new MirrorError(`${name}: ${reason}`);
  return body;
}

function verified(blob: Buffer, sig: Buffer, publicKeyPem: string, name: string): void {
  if (!verifyCosignSignature(blob, sig.toString('utf8').trim(), publicKeyPem)) {
    throw new MirrorError(`${name}: the signature does not verify against the signing key`);
  }
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/** A file the release names must be exactly that file (R49 P2). */
function pinned(pins: ReleasePins, name: string, body: Buffer): void {
  const check = checkPinnedAsset(pins, name, sha256(body));
  if (check === 'mismatch') throw new MirrorError(`${name}: not the file the release manifest names (SHA-256 differs)`);
  if (check === 'missing') throw new MirrorError(`${name}: the release manifest names files, but not this one`);
}

/** Download, verify and write one release into `dir`. Throws MirrorError with the reason. */
async function fetchRelease(io: MirrorIo, tag: string, dir: string, publicKeyPem: string): Promise<void> {
  const files: Record<string, string> = {};
  const keep = (name: string, body: Buffer) => {
    writeFileSync(join(dir, name), body);
    files[name] = sha256(body);
  };

  const manifestSig = await download(io, tag, SIGNATURE_ASSET, SIG_MAX_BYTES, SMALL_TIMEOUT_MS);
  const manifest = await download(io, tag, MANIFEST_ASSET, MANIFEST_MAX_BYTES, SMALL_TIMEOUT_MS);
  verified(manifest, manifestSig, publicKeyPem, MANIFEST_ASSET);
  let parsed: { version?: unknown; commit?: unknown; assets?: unknown };
  try {
    parsed = JSON.parse(manifest.toString('utf8')) as typeof parsed;
  } catch {
    throw new MirrorError(`${MANIFEST_ASSET}: not valid JSON`);
  }
  if (parsed.version !== versionOf(tag)) {
    throw new MirrorError(`${MANIFEST_ASSET}: signed for version ${JSON.stringify(parsed.version)}, not ${versionOf(tag)}`);
  }
  const read = releasePinsFrom(parsed);
  if (!read.ok) throw new MirrorError(`${MANIFEST_ASSET}: ${read.reason}`);
  const pins = read.pins;
  keep(MANIFEST_ASSET, manifest);
  keep(SIGNATURE_ASSET, manifestSig);

  // One binary in memory at a time: each is written as soon as it verifies.
  for (const arch of MIRROR_ARCHES) {
    const name = `insula-linux-${arch}`;
    const sig = await download(io, tag, `${name}.sig`, SIG_MAX_BYTES, SMALL_TIMEOUT_MS);
    const binary = await download(io, tag, name, BINARY_MAX_BYTES, BINARY_TIMEOUT_MS);
    verified(binary, sig, publicKeyPem, name);
    pinned(pins, name, binary);
    keep(name, binary);
    keep(`${name}.sig`, sig);
  }

  // The join script a new node runs (R49 P2). Only a release that names it
  // publishes it; an older one is mirrored without, and joins from GitHub.
  if (pins.assets[JOIN_SCRIPT_ASSET] !== undefined) {
    const script = await download(io, tag, JOIN_SCRIPT_ASSET, SCRIPT_MAX_BYTES, SMALL_TIMEOUT_MS);
    pinned(pins, JOIN_SCRIPT_ASSET, script);
    keep(JOIN_SCRIPT_ASSET, script);
  }

  const notes = await io.client.releaseNotes(tag);
  if (notes.source === 'unreachable') throw new MirrorError(`${NOTES_ASSET}: the release notes could not be read`);
  if (notes.notes) keep(NOTES_ASSET, Buffer.from(`${notes.notes}\n`));

  writeFileSync(join(dir, COMPLETE_MARKER), `${JSON.stringify({ tag, sha256: files }, null, 2)}\n`);
}

function takeLock(to: string): () => void {
  const lock = join(to, LOCK_FILE);
  let fd: number;
  try {
    fd = openSync(lock, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new MirrorError(`another mirror run holds ${lock} — remove it if no run is active`);
    }
    throw err;
  }
  writeFileSync(fd, `${process.pid}\n`);
  closeSync(fd);
  return () => rmSync(lock, { force: true });
}

export async function mirrorReleases(opts: MirrorOptions, io: MirrorIo): Promise<MirrorResult> {
  mkdirSync(opts.to, { recursive: true });
  const release = takeLock(opts.to);
  try {
    // Partial folders belong to runs that were interrupted (the lock rules out a live one).
    for (const d of readdirSync(opts.to)) {
      if (d.startsWith('.partial-')) rmSync(join(opts.to, d), { recursive: true, force: true });
    }

    const releases = await io.client.listReleases();
    if (!releases) throw new MirrorError(`could not list the releases of ${describeReleaseSource(io.client.source)}`);
    const wanted = releasesToMirror(releases, opts.keep, opts.prereleases);
    io.log(`${wanted.length} release(s) to hold: ${wanted.join(', ') || 'none'}`);

    const present = new Set(completeTags(opts.to));
    const mirrored: string[] = [];
    const alreadyPresent: string[] = [];
    const failed: Array<{ tag: string; reason: string }> = [];
    for (const tag of wanted) {
      if (present.has(tag)) {
        alreadyPresent.push(tag);
        continue;
      }
      io.log(`${tag}: downloading`);
      const partial = mkdtempSync(join(opts.to, `.partial-${tag}-`));
      // mkdtemp makes the folder 0700; a web server that does not run as this
      // user could not read the release it is meant to serve.
      chmodSync(partial, 0o755);
      try {
        await fetchRelease(io, tag, partial, opts.publicKeyPem);
        rmSync(join(opts.to, tag), { recursive: true, force: true }); // an incomplete earlier copy
        renameSync(partial, join(opts.to, tag));
        mirrored.push(tag);
        io.log(`${tag}: verified and mirrored`);
      } catch (err) {
        rmSync(partial, { recursive: true, force: true });
        if (!(err instanceof MirrorError)) throw err;
        failed.push({ tag, reason: err.message });
        io.log(`${tag}: NOT mirrored — ${err.message}`);
      }
    }

    const pruned: string[] = [];
    // Never prune on a run that could not stand in for what it would remove: a
    // source that listed nothing (a broken index, an outage) or a release that
    // failed here would otherwise empty the mirror of good releases.
    const pruneWithheld = opts.prune && (wanted.length === 0 || failed.length > 0);
    if (pruneWithheld) {
      io.log(wanted.length === 0
        ? 'not pruning: the source listed no release this run would hold'
        : 'not pruning: a release failed in this run');
    }
    if (opts.prune && !pruneWithheld) {
      const hold = new Set(wanted);
      for (const tag of completeTags(opts.to)) {
        if (hold.has(tag)) continue;
        rmSync(join(opts.to, tag), { recursive: true, force: true });
        pruned.push(tag);
      }
    }

    return { mirrored, alreadyPresent, failed, pruned, indexed: writeIndex(opts.to) };
  } finally {
    release();
  }
}

