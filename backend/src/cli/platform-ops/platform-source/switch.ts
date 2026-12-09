/**
 * R49 — move the platform's Flux source between git and the signed OCI artifact.
 *
 * use-oci: the cluster stops applying `k8s/` from a git tag and applies it from
 * the release's cosign-signed OCI artifact. Flux verifies the artifact against
 * the platform's key before anything is applied, and a production source is
 * pinned by the digest the release's signed manifest names, so a moved or
 * forged tag is never applied. Idempotent and safe to retry:
 *   1. nothing to do on a branch-following (DEV) source, or when the platform
 *      Kustomization already reads an OCIRepository;
 *   2. the running release's signed manifest names the artifact (and the commit
 *      the git tag must still name — a moved tag stops the switch here);
 *   3. the key Secret and the OCIRepository are written, and must verify;
 *   4. the Kustomization is pointed at it and must apply it, else it is pointed
 *      back at git;
 *   5. the GitRepository is suspended and kept, so use-git is one step back.
 *
 * use-git is the reverse: resume the GitRepository at the release the OCI source
 * is on, point the Kustomization back, suspend the OCIRepository. A rollback to a
 * release from before the switch needs it first.
 */
import type { FetchedReleasePins } from '../../../modules/release-source/signed-manifest.js';
import {
  condition,
  observedCurrent,
  PLATFORM_KUSTOMIZATION,
  REGISTRY_CA_SECRET,
  RELEASE_KEY_SECRET,
  type FluxIo,
  type FluxObjectState,
} from './flux-io.js';

const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+(?:-rc\.\d+)?$/;
const POLL_MS = 5_000;

export interface SwitchDeps {
  readonly io: FluxIo;
  /** Release `version`'s verified pins through the cluster's release source. */
  readonly readPins: (version: string) => Promise<FetchedReleasePins>;
  readonly publicKeyPem: string;
  /** A private CA the manifests registry is signed by; null for a public one. */
  readonly registryCaPem: string | null;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly log: (line: string) => void;
}

export interface SwitchOptions {
  /** How long the new source has to fetch and verify. */
  readonly sourceTimeoutMs: number;
  /** How long the Kustomization has to apply from it. */
  readonly applyTimeoutMs: number;
}

export type SwitchOutcome = 'switched' | 'unchanged' | 'failed';

export interface SwitchResult {
  readonly outcome: SwitchOutcome;
  readonly detail: string;
}

const done = (outcome: SwitchOutcome, detail: string): SwitchResult => ({ outcome, detail });

interface SourceRef {
  readonly kind: string;
  readonly name: string;
}

function sourceRefOf(ks: FluxObjectState): SourceRef | null {
  const ref = ks.spec['sourceRef'] as { kind?: string; name?: string } | undefined;
  return ref?.name ? { kind: ref.kind || 'GitRepository', name: ref.name } : null;
}

/** `v2026.12.6@sha1:<hex>` → its tag and commit. */
export function parseGitRevision(revision: string | null): { tag: string; commit: string | null } | null {
  if (!revision) return null;
  const m = /^([^@]+)@sha(?:1|256):([0-9a-f]+)$/.exec(revision);
  return m ? { tag: m[1] ?? '', commit: m[2] ?? null } : null;
}

function readyTrue(s: FluxObjectState): boolean {
  return condition(s, 'Ready')?.status === 'True';
}

function readyMessage(s: FluxObjectState | null): string {
  const c = s ? condition(s, 'Ready') : null;
  return c ? `${c.reason ?? c.status}: ${c.message ?? ''}`.slice(0, 300) : 'not reconciled yet';
}

type Waited = { readonly ok: true; readonly state: FluxObjectState } | { readonly ok: false; readonly reason: string };

/** Poll until `check` decides; a timeout reports the last Ready message. */
async function waitFor(
  deps: SwitchDeps,
  timeoutMs: number,
  read: () => Promise<FluxObjectState | null>,
  check: (s: FluxObjectState) => 'ok' | 'wait' | string,
): Promise<Waited> {
  const deadline = deps.now() + timeoutMs;
  let last: FluxObjectState | null = null;
  for (;;) {
    last = await read();
    if (last && observedCurrent(last)) {
      const verdict = check(last);
      if (verdict === 'ok') return { ok: true, state: last };
      if (verdict !== 'wait') return { ok: false, reason: verdict };
    }
    if (deps.now() >= deadline) return { ok: false, reason: `not ready after ${Math.round(timeoutMs / 1000)}s — ${readyMessage(last)}` };
    await deps.sleep(POLL_MS);
  }
}

/** Wait for the platform Kustomization to apply `revision`; fails fast on a failed attempt at it. */
function waitApplied(deps: SwitchDeps, opts: SwitchOptions, revision: string): Promise<Waited> {
  return waitFor(deps, opts.applyTimeoutMs, () => deps.io.read('Kustomization', PLATFORM_KUSTOMIZATION), (ks) => {
    if (readyTrue(ks) && ks.lastAppliedRevision === revision) return 'ok';
    if (condition(ks, 'Ready')?.status === 'False' && ks.lastAttemptedRevision === revision) return `the apply failed — ${readyMessage(ks)}`;
    return 'wait';
  });
}

const REVERT_ATTEMPTS = 5;

/** A revert must not die on one kube-API blip: retry it, and say where it was left if it never lands. */
async function patchRetrying(deps: SwitchDeps, patch: () => Promise<void>): Promise<string | null> {
  let last = '';
  for (let attempt = 1; attempt <= REVERT_ATTEMPTS; attempt++) {
    try {
      await patch();
      return null;
    } catch (err) {
      last = err instanceof Error ? err.message.split('\n')[0] : String(err);
      if (attempt < REVERT_ATTEMPTS) await deps.sleep(POLL_MS);
    }
  }
  return last;
}

/** Point the Kustomization at `to`; on a failed apply point it back at `from`. */
async function repoint(deps: SwitchDeps, opts: SwitchOptions, from: SourceRef, to: SourceRef, revision: string): Promise<string | null> {
  await deps.io.patchSpec('Kustomization', PLATFORM_KUSTOMIZATION, { sourceRef: { kind: to.kind, name: to.name } });
  deps.log(`Kustomization ${PLATFORM_KUSTOMIZATION} now reads ${to.kind}/${to.name}; waiting for it to apply ${revision}`);
  const applied = await waitApplied(deps, opts, revision);
  if (applied.ok) return null;
  const stuck = await patchRetrying(deps, () => deps.io.patchSpec('Kustomization', PLATFORM_KUSTOMIZATION, { sourceRef: { kind: from.kind, name: from.name } }));
  if (stuck !== null) {
    return `${applied.reason}; pointing the Kustomization back at ${from.kind}/${from.name} failed too (${stuck}), so it still reads ${to.kind}/${to.name} — ` +
      `set flux-system/${PLATFORM_KUSTOMIZATION} spec.sourceRef to ${from.kind}/${from.name} by hand`;
  }
  return `${applied.reason}; the Kustomization reads ${from.kind}/${from.name} again`;
}

function ociSpec(repository: string, ref: Readonly<Record<string, string | null>>, withCa: boolean): Record<string, unknown> {
  return {
    interval: '1m',
    url: `oci://${repository}`,
    ref,
    verify: { provider: 'cosign', secretRef: { name: RELEASE_KEY_SECRET } },
    certSecretRef: withCa ? { name: REGISTRY_CA_SECRET } : null,
    suspend: false,
  };
}

/** The same spec without the keys a merge patch would remove (a create takes no nulls). */
function withoutNulls(v: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(v)
      .filter(([, x]) => x !== null)
      .map(([k, x]) => [k, typeof x === 'object' && x !== null && !Array.isArray(x) ? withoutNulls(x as Record<string, unknown>) : x]),
  );
}

export async function useOci(deps: SwitchDeps, opts: SwitchOptions): Promise<SwitchResult> {
  const { io } = deps;
  const ks = await io.read('Kustomization', PLATFORM_KUSTOMIZATION);
  if (!ks) return done('failed', `no ${PLATFORM_KUSTOMIZATION} Kustomization in flux-system — is this a Flux-managed cluster?`);
  const from = sourceRefOf(ks);
  if (!from) return done('failed', `the ${PLATFORM_KUSTOMIZATION} Kustomization names no source`);
  if (from.kind === 'OCIRepository') return done('unchanged', `the platform already applies the signed manifests from OCIRepository/${from.name}`);
  if (from.kind !== 'GitRepository') return done('failed', `the platform reads a ${from.kind}, which this command does not switch`);

  const git = await io.read('GitRepository', from.name);
  if (!git) return done('failed', `GitRepository ${from.name} not found`);
  const gitRef = (git.spec['ref'] ?? {}) as { branch?: string; tag?: string; semver?: string; commit?: string };
  if (gitRef.branch || gitRef.commit) {
    return done('unchanged', `the platform follows ${gitRef.branch ? `branch ${gitRef.branch}` : 'a commit'}, which has no signed release to switch to`);
  }
  if (ks.spec['suspend'] === true) return done('failed', `the ${PLATFORM_KUSTOMIZATION} Kustomization is suspended (a restore may be running); try again once it is resumed`);
  if (!readyTrue(ks)) return done('failed', `the ${PLATFORM_KUSTOMIZATION} Kustomization is not Ready on git (${readyMessage(ks)}); the switch needs a healthy apply to compare against`);

  const channel = gitRef.semver?.trim() ? gitRef.semver.trim() : null;
  const fetched = parseGitRevision(git.artifactRevision);
  const tag = channel ? fetched?.tag : gitRef.tag;
  if (!tag || !RELEASE_TAG_RE.test(tag)) {
    return done('failed', channel ? 'the git source has not fetched a release yet' : `the git source pins no release tag (${JSON.stringify(gitRef)})`);
  }
  const read = await deps.readPins(tag.slice(1));
  if (!read.ok) return done('failed', `release ${tag}'s signed manifest could not be read from ${read.where}: ${read.reason}`);
  const artifact = read.pins.manifests;
  if (!artifact) return done('failed', `release ${tag} publishes no signed manifests artifact, so there is nothing to switch to yet`);
  // The git tag must still name the commit the release was signed for.
  if (read.pins.commit && fetched?.tag === tag && fetched.commit && fetched.commit !== read.pins.commit) {
    return done('failed', `git tag ${tag} now names commit ${fetched.commit}, but release ${tag} was signed for ${read.pins.commit} — the tag was moved; not switching`);
  }
  deps.log(`release ${tag} publishes oci://${artifact.repository}@${artifact.digest}`);

  await io.putSecret(RELEASE_KEY_SECRET, { 'cosign.pub': deps.publicKeyPem });
  if (deps.registryCaPem !== null) await io.putSecret(REGISTRY_CA_SECRET, { 'ca.crt': deps.registryCaPem });
  const ref = channel ? { semver: channel, tag: null, digest: null } : { tag, digest: artifact.digest, semver: null };
  const spec = ociSpec(artifact.repository, ref, deps.registryCaPem !== null);
  if (await io.read('OCIRepository', from.name)) await io.patchSpec('OCIRepository', from.name, spec);
  else await io.createOciRepository(from.name, withoutNulls(spec));
  deps.log(`OCIRepository ${from.name} written (${channel ? `channel ${channel}` : `${tag} @ ${artifact.digest.slice(0, 19)}…`}); waiting for it to verify`);

  const to = { kind: 'OCIRepository', name: from.name };
  const verified = await waitFor(deps, opts.sourceTimeoutMs, () => io.read('OCIRepository', from.name), (s) => {
    const v = condition(s, 'SourceVerified');
    if (v?.status === 'False') return `its signature did not verify against the platform's key — ${v.message ?? v.reason ?? ''}`.trim();
    if (!readyTrue(s) || v?.status !== 'True' || !s.artifactRevision) return 'wait';
    if (!channel) return s.artifactRevision === artifact.digest || s.artifactRevision.endsWith(`@${artifact.digest}`) ? 'ok' : 'wait';
    // A channel resolves the newest verified tag on its own. The switch re-applies the release git runs, so it
    // must have picked that release, and under that tag exactly the artifact the release signed for.
    const picked = parseGitRevision(s.artifactRevision);
    if (picked?.tag !== tag) return `the channel resolved ${picked?.tag ?? s.artifactRevision}, not ${tag} that git applies — try again once git has fetched it too`;
    if (!s.artifactRevision.endsWith(`@${artifact.digest}`)) return `tag ${tag} on the registry is ${s.artifactRevision.split('@')[1] ?? s.artifactRevision}, not the artifact release ${tag} was signed for (${artifact.digest})`;
    return 'ok';
  });
  if (!verified.ok) return done('failed', `OCIRepository ${from.name}: ${verified.reason}; the platform still applies from git`);
  const revision = verified.state.artifactRevision as string;

  const failed = await repoint(deps, opts, from, to, revision);
  if (failed) return done('failed', failed);
  await io.patchSpec('GitRepository', from.name, { suspend: true });
  return done('switched', `the platform applies the signed manifests ${revision} from OCIRepository/${from.name}; GitRepository/${from.name} is suspended (insula platform-source use-git goes back)`);
}

export async function useGit(deps: SwitchDeps, opts: SwitchOptions): Promise<SwitchResult> {
  const { io } = deps;
  const ks = await io.read('Kustomization', PLATFORM_KUSTOMIZATION);
  if (!ks) return done('failed', `no ${PLATFORM_KUSTOMIZATION} Kustomization in flux-system`);
  const from = sourceRefOf(ks);
  if (!from) return done('failed', `the ${PLATFORM_KUSTOMIZATION} Kustomization names no source`);
  if (from.kind === 'GitRepository') return done('unchanged', `the platform already applies from GitRepository/${from.name}`);
  if (from.kind !== 'OCIRepository') return done('failed', `the platform reads a ${from.kind}, which this command does not switch`);
  const oci = await io.read('OCIRepository', from.name);
  const git = await io.read('GitRepository', from.name);
  if (!git) return done('failed', `there is no GitRepository/${from.name} to go back to`);

  const ociRef = (oci?.spec['ref'] ?? {}) as { tag?: string; semver?: string };
  const channel = Boolean(ociRef.semver?.trim());
  // A pinned source goes back to the release it is on; a channel keeps the git source's own range.
  const tag = channel ? null : (parseGitRevision(oci?.artifactRevision ?? null)?.tag ?? ociRef.tag ?? null);
  if (!channel && (!tag || !RELEASE_TAG_RE.test(tag))) return done('failed', `OCIRepository/${from.name} pins no release tag to go back to`);
  await io.patchSpec('GitRepository', from.name, tag ? { suspend: false, ref: { tag, branch: null, commit: null } } : { suspend: false });
  deps.log(`GitRepository ${from.name} resumed${tag ? ` at ${tag}` : ''}; waiting for it to fetch`);

  const fetched = await waitFor(deps, opts.sourceTimeoutMs, () => io.read('GitRepository', from.name), (s) =>
    readyTrue(s) && s.artifactRevision && (!tag || s.artifactRevision.startsWith(`${tag}@`)) ? 'ok' : 'wait');
  if (!fetched.ok) {
    await io.patchSpec('GitRepository', from.name, { suspend: true });
    return done('failed', `GitRepository ${from.name}: ${fetched.reason}; the platform still applies the signed manifests`);
  }
  const failed = await repoint(deps, opts, from, { kind: 'GitRepository', name: from.name }, fetched.state.artifactRevision as string);
  if (failed) {
    await io.patchSpec('GitRepository', from.name, { suspend: true });
    return done('failed', failed);
  }
  if (oci) await io.patchSpec('OCIRepository', from.name, { suspend: true });
  return done('switched', `the platform applies ${fetched.state.artifactRevision} from GitRepository/${from.name}; OCIRepository/${from.name} is suspended`);
}
