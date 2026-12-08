import { describe, it, expect } from 'vitest';
import type { FluxIo, FluxKind, FluxObjectState } from './flux-io.js';
import type { FetchedReleasePins } from '../../../modules/release-source/signed-manifest.js';
import { parseGitRevision, useGit, useOci, type SwitchDeps } from './switch.js';

const COMMIT = 'a'.repeat(40);
const DIGEST = `sha256:${'d'.repeat(64)}`;
const REPO = 'ghcr.io/insulahq/insula/platform-manifests';
const NAME = 'hosting-platform-production';
const OPTS = { sourceTimeoutMs: 60_000, applyTimeoutMs: 60_000 };

type Obj = { spec: Record<string, unknown>; status: Partial<FluxObjectState> };

/**
 * A fake Flux: each read first lets the "controllers" react to the spec, the
 * way source-controller and kustomize-controller would between polls.
 */
class FakeFlux implements FluxIo {
  readonly objects = new Map<string, Obj>();
  readonly writes: string[] = [];
  readonly secrets = new Map<string, Record<string, string>>();
  ociVerifies = true;
  applySucceeds = true;
  gitApplies = true;
  gitCommit = COMMIT;
  /** What a channel OCIRepository resolves; by default the release git runs, signed. */
  ociChannelRevision = `v2026.12.6-rc.1@${DIGEST}`;
  /** Kustomization patches that throw before one lands (a kube-API blip). */
  failKsPatchesAfter = Infinity;
  failKsPatches = 0;

  constructor(gitRef: Record<string, unknown>, opts: { ks?: Partial<Obj['status']>; ksSuspend?: boolean; sourceKind?: string } = {}) {
    this.objects.set(`GitRepository/${NAME}`, { spec: { ref: gitRef }, status: {} });
    this.objects.set(`Kustomization/platform`, {
      spec: { sourceRef: { kind: opts.sourceKind ?? 'GitRepository', name: NAME }, ...(opts.ksSuspend ? { suspend: true } : {}) },
      status: {},
    });
    if (opts.ks?.conditions?.[0]?.status === 'False') this.gitApplies = false;
  }

  private react(): void {
    const git = this.objects.get(`GitRepository/${NAME}`);
    if (git && git.spec['suspend'] !== true) {
      const ref = git.spec['ref'] as { tag?: string; semver?: string };
      git.status = { conditions: [{ type: 'Ready', status: 'True' }], artifactRevision: `${ref.tag ?? 'v2026.12.6-rc.1'}@sha1:${this.gitCommit}` };
    }
    const oci = this.objects.get(`OCIRepository/${NAME}`);
    if (oci) {
      const ref = oci.spec['ref'] as { digest?: string };
      oci.status = this.ociVerifies
        ? { conditions: [{ type: 'Ready', status: 'True' }, { type: 'SourceVerified', status: 'True' }], artifactRevision: ref.digest ?? this.ociChannelRevision }
        : { conditions: [{ type: 'Ready', status: 'False', reason: 'VerificationError' }, { type: 'SourceVerified', status: 'False', message: 'no matching signatures' }] };
    }
    const ks = this.objects.get('Kustomization/platform');
    if (ks) {
      const src = ks.spec['sourceRef'] as { kind: string; name: string };
      const rev = this.objects.get(`${src.kind}/${src.name}`)?.status.artifactRevision ?? null;
      const ok = src.kind === 'GitRepository' ? this.gitApplies : this.applySucceeds;
      ks.status = ok
        ? { conditions: [{ type: 'Ready', status: 'True' }], lastAppliedRevision: rev, lastAttemptedRevision: rev }
        : { conditions: [{ type: 'Ready', status: 'False', reason: 'ReconciliationFailed', message: 'dry-run failed' }], lastAttemptedRevision: rev };
    }
  }

  async read(kind: FluxKind, name: string): Promise<FluxObjectState | null> {
    this.react();
    const o = this.objects.get(`${kind}/${name}`);
    if (!o) return null;
    return {
      spec: o.spec, generation: 1, observedGeneration: 1, conditions: o.status.conditions ?? [],
      artifactRevision: o.status.artifactRevision ?? null, lastAppliedRevision: o.status.lastAppliedRevision ?? null,
      lastAttemptedRevision: o.status.lastAttemptedRevision ?? null,
    };
  }

  async patchSpec(kind: FluxKind, name: string, spec: Readonly<Record<string, unknown>>): Promise<void> {
    this.writes.push(`patch ${kind} ${JSON.stringify(spec)}`);
    if (kind === 'Kustomization' && this.failKsPatchesAfter-- <= 0 && this.failKsPatches-- > 0) throw new Error('etcdserver: request timed out\nstack');
    const o = this.objects.get(`${kind}/${name}`);
    if (!o) throw new Error('404');
    o.spec = merge(o.spec, spec);
  }

  async createOciRepository(name: string, spec: Readonly<Record<string, unknown>>): Promise<void> {
    this.writes.push(`create OCIRepository ${JSON.stringify(spec)}`);
    this.objects.set(`OCIRepository/${name}`, { spec: { ...spec }, status: {} });
  }

  async putSecret(name: string, data: Readonly<Record<string, string>>): Promise<void> {
    this.writes.push(`secret ${name}`);
    this.secrets.set(name, { ...data });
  }

  sourceRef(): unknown {
    return this.objects.get('Kustomization/platform')?.spec['sourceRef'];
  }
}

function merge(a: Record<string, unknown>, b: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v === null) delete out[k];
    else if (typeof v === 'object' && !Array.isArray(v) && typeof out[k] === 'object' && out[k] !== null) out[k] = merge(out[k] as Record<string, unknown>, v as Record<string, unknown>);
    else out[k] = v;
  }
  return out;
}

const pinsWith = (manifests: unknown, commit: string | null = COMMIT) =>
  async (): Promise<FetchedReleasePins> => ({ ok: true, pins: { commit, assets: {}, manifests: manifests as never } });

function deps(io: FluxIo, over: Partial<SwitchDeps> = {}): SwitchDeps & { lines: string[]; asked: string[] } {
  let t = 0;
  const lines: string[] = [];
  const asked: string[] = [];
  const readPins = over.readPins ?? pinsWith({ repository: REPO, digest: DIGEST });
  return {
    io,
    publicKeyPem: 'PEM',
    registryCaPem: null,
    sleep: async (ms) => { t += ms; },
    now: () => t,
    log: (l) => lines.push(l),
    ...over,
    readPins: async (v) => { asked.push(v); return readPins(v); },
    lines,
    asked,
  };
}

describe('use-oci', () => {
  it('switches a pinned production source to the signed artifact, verified and applied, and keeps git suspended', async () => {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    const d = deps(io);
    const r = await useOci(d, OPTS);
    expect(r.outcome).toBe('switched');
    expect(d.asked).toEqual(['2026.12.6']);
    expect(io.secrets.get('platform-release-key')).toEqual({ 'cosign.pub': 'PEM' });
    const oci = io.objects.get(`OCIRepository/${NAME}`)!.spec;
    expect(oci).toMatchObject({
      url: `oci://${REPO}`, ref: { tag: 'v2026.12.6', digest: DIGEST },
      verify: { provider: 'cosign', secretRef: { name: 'platform-release-key' } }, suspend: false,
    });
    expect(oci).not.toHaveProperty('certSecretRef');
    expect(io.sourceRef()).toEqual({ kind: 'OCIRepository', name: NAME });
    expect(io.objects.get(`GitRepository/${NAME}`)!.spec['suspend']).toBe(true);
  });

  it('a channel source (staging) follows the same channel, from the release git fetched', async () => {
    const io = new FakeFlux({ semver: '>=0.0.0-0' });
    const d = deps(io);
    expect((await useOci(d, OPTS)).outcome).toBe('switched');
    expect(d.asked).toEqual(['2026.12.6-rc.1']);
    expect(io.objects.get(`OCIRepository/${NAME}`)!.spec['ref']).toEqual({ semver: '>=0.0.0-0' });
  });

  it('writes the registry CA when one is given', async () => {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    expect((await useOci(deps(io, { registryCaPem: 'CA' }), OPTS)).outcome).toBe('switched');
    expect(io.secrets.get('platform-manifests-registry-ca')).toEqual({ 'ca.crt': 'CA' });
    expect(io.objects.get(`OCIRepository/${NAME}`)!.spec['certSecretRef']).toEqual({ name: 'platform-manifests-registry-ca' });
  });

  it.each([
    ['a DEV branch', { branch: 'development' }, /branch development/],
    ['a commit pin', { commit: COMMIT }, /a commit/],
  ])('changes nothing on %s', async (_l, ref, why) => {
    const io = new FakeFlux(ref);
    const r = await useOci(deps(io), OPTS);
    expect(r.outcome).toBe('unchanged');
    expect(r.detail).toMatch(why);
    expect(io.writes).toEqual([]);
  });

  it('changes nothing when the platform already reads the OCI source', async () => {
    const io = new FakeFlux({ tag: 'v2026.12.6' }, { sourceKind: 'OCIRepository' });
    const r = await useOci(deps(io), OPTS);
    expect(r.outcome).toBe('unchanged');
    expect(io.writes).toEqual([]);
  });

  it.each([
    ['the manifest cannot be read', async (): Promise<FetchedReleasePins> => ({ ok: false, where: 'github.com/insulahq/insula', reason: 'not found' }), /could not be read from github\.com\/insulahq\/insula: not found/],
    ['the release publishes no artifact', pinsWith(null), /publishes no signed manifests artifact/],
    ['the git tag was moved', pinsWith({ repository: REPO, digest: DIGEST }, 'b'.repeat(40)), /tag was moved/],
  ])('refuses before writing anything when %s', async (_l, readPins, why) => {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    const r = await useOci(deps(io, { readPins }), OPTS);
    expect(r.outcome).toBe('failed');
    expect(r.detail).toMatch(why);
    expect(io.writes).toEqual([]);
  });

  it.each([
    ['suspended', { ksSuspend: true }, /suspended/],
    ['not Ready on git', { ks: { conditions: [{ type: 'Ready', status: 'False', reason: 'BuildFailed', message: 'x' }] } }, /not Ready on git/],
  ])('refuses while the Kustomization is %s', async (_l, opts, why) => {
    const io = new FakeFlux({ tag: 'v2026.12.6' }, opts);
    const r = await useOci(deps(io), OPTS);
    expect(r.outcome).toBe('failed');
    expect(r.detail).toMatch(why);
    expect(io.writes).toEqual([]);
  });

  it('leaves the platform on git when the artifact does not verify', async () => {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    io.ociVerifies = false;
    const r = await useOci(deps(io), OPTS);
    expect(r.outcome).toBe('failed');
    expect(r.detail).toMatch(/did not verify.*no matching signatures.*still applies from git/);
    expect(io.sourceRef()).toEqual({ kind: 'GitRepository', name: NAME });
    expect(io.objects.get(`GitRepository/${NAME}`)!.spec['suspend']).toBeUndefined();
  });

  it('points the Kustomization back at git when the apply from the artifact fails', async () => {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    io.applySucceeds = false;
    const r = await useOci(deps(io), OPTS);
    expect(r.outcome).toBe('failed');
    expect(r.detail).toMatch(/apply failed.*reads GitRepository\/hosting-platform-production again/);
    expect(io.sourceRef()).toEqual({ kind: 'GitRepository', name: NAME });
    expect(io.objects.get(`GitRepository/${NAME}`)!.spec['suspend']).toBeUndefined();
  });

  it('retries the revert through a kube-API blip', async () => {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    io.applySucceeds = false;
    io.failKsPatchesAfter = 1;
    io.failKsPatches = 2;
    const r = await useOci(deps(io), OPTS);
    expect(r.detail).toMatch(/reads GitRepository\/hosting-platform-production again/);
    expect(io.sourceRef()).toEqual({ kind: 'GitRepository', name: NAME });
  });

  it('says where the Kustomization was left, and what to do, when the revert never lands', async () => {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    io.applySucceeds = false;
    io.failKsPatchesAfter = 1;
    io.failKsPatches = Infinity;
    const r = await useOci(deps(io), OPTS);
    expect(r.outcome).toBe('failed');
    expect(r.detail).toMatch(/failed too \(etcdserver: request timed out\), so it still reads OCIRepository\/hosting-platform-production — set flux-system\/platform spec\.sourceRef to GitRepository\/hosting-platform-production by hand$/);
  });

  it.each([
    ['a newer release than git runs', `v2026.12.7@${DIGEST}`, /channel resolved v2026\.12\.7, not v2026\.12\.6-rc\.1 that git applies/],
    ['another signed artifact under the release tag', `v2026.12.6-rc.1@sha256:${'e'.repeat(64)}`, /not the artifact release v2026\.12\.6-rc\.1 was signed for/],
  ])('a channel that resolves %s is not switched to', async (_l, revision, why) => {
    const io = new FakeFlux({ semver: '>=0.0.0-0' });
    io.ociChannelRevision = revision;
    const r = await useOci(deps(io), OPTS);
    expect(r.outcome).toBe('failed');
    expect(r.detail).toMatch(why);
    expect(io.sourceRef()).toEqual({ kind: 'GitRepository', name: NAME });
  });

  it('re-uses an OCIRepository a failed attempt left, patching it in full', async () => {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    io.objects.set(`OCIRepository/${NAME}`, { spec: { url: 'oci://old.example.test/x', ref: { semver: '*' }, suspend: true }, status: {} });
    expect((await useOci(deps(io), OPTS)).outcome).toBe('switched');
    expect(io.writes.some((w) => w.startsWith('create'))).toBe(false);
    expect(io.objects.get(`OCIRepository/${NAME}`)!.spec).toMatchObject({ url: `oci://${REPO}`, ref: { tag: 'v2026.12.6', digest: DIGEST }, suspend: false });
    expect(io.objects.get(`OCIRepository/${NAME}`)!.spec['ref']).not.toHaveProperty('semver');
  });
});

describe('use-git', () => {
  async function switched(): Promise<FakeFlux> {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    expect((await useOci(deps(io), OPTS)).outcome).toBe('switched');
    io.objects.get(`OCIRepository/${NAME}`)!.status.artifactRevision = undefined;
    return io;
  }

  it('resumes git at the release the OCI source is on and points the Kustomization back', async () => {
    const io = await switched();
    const r = await useGit(deps(io), OPTS);
    expect(r.outcome).toBe('switched');
    expect(io.objects.get(`GitRepository/${NAME}`)!.spec).toMatchObject({ ref: { tag: 'v2026.12.6' } });
    expect(io.objects.get(`GitRepository/${NAME}`)!.spec['suspend']).toBe(false);
    expect(io.sourceRef()).toEqual({ kind: 'GitRepository', name: NAME });
    expect(io.objects.get(`OCIRepository/${NAME}`)!.spec['suspend']).toBe(true);
  });

  it('changes nothing on a cluster that reads git', async () => {
    const io = new FakeFlux({ tag: 'v2026.12.6' });
    expect((await useGit(deps(io), OPTS)).outcome).toBe('unchanged');
    expect(io.writes).toEqual([]);
  });
});

describe('parseGitRevision', () => {
  it('reads a tag and commit, and nothing else', () => {
    expect(parseGitRevision(`v2026.12.6@sha1:${COMMIT}`)).toEqual({ tag: 'v2026.12.6', commit: COMMIT });
    expect(parseGitRevision('v2026.12.6')).toBeNull();
    expect(parseGitRevision(null)).toBeNull();
  });
});
